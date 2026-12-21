import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { checkCloudKitError, CloudKitClient, CloudKitError, type SessionDisconnectReason } from "../private-icloud/cloudkit.js";
import { ICloudSessions } from "../private-icloud/session.js";
import { browserAuthorizationURL, exchangeBrowserIdentity, verifyProductGrant } from "../private-icloud/oauth.js";
import { anchorProduct, anchorTools } from "../private-icloud/anchor.js";
import { createPrivateICloudWorker } from "../private-icloud/worker.js";
import { HOSTED_ROUTES, routeForActivation } from "../hosted.js";

const issuer = "https://fixture.auth0.com/";
const subject = "google-oauth2|owner-a";
const otherSubject = "google-oauth2|owner-b";
const env = { AUTH0_ISSUER: issuer, AUTH0_BROWSER_CLIENT_ID: "test-browser-client" };
const product = { ...anchorProduct, origin: "https://test-anchor.example" };
const zoneID = { zoneName: "com.apple.coredata.cloudkit.zone", ownerRecordName: "apple-owner-a" };
const tagId = "db2bc87f-9a3a-47ac-a2b9-b9bdc4eb0a19";

async function database(beforeDiagnostics?: (sql: DatabaseSync) => void, beforeBrowserRequired?: (sql: DatabaseSync) => void) {
  const sql = new DatabaseSync(":memory:");
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0001_pairing.sql", import.meta.url), "utf8"));
  beforeDiagnostics?.(sql);
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0002_session_diagnostics.sql", import.meta.url), "utf8"));
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0003_browser_revocation.sql", import.meta.url), "utf8"));
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0004_native_devices.sql", import.meta.url), "utf8"));
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0005_native_attempt_diagnostics.sql", import.meta.url), "utf8"));
  beforeBrowserRequired?.(sql);
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0006_native_browser_required.sql", import.meta.url), "utf8"));
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0007_device_execution.sql", import.meta.url), "utf8"));
  sql.exec(await readFile(new URL("../../private-icloud/migrations/0008_execution_identity_diagnostics.sql", import.meta.url), "utf8"));
  const db = {
    prepare(query: string) {
      const statement = sql.prepare(query);
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async first() { return statement.get(...args) ?? null; },
            async run() { return { meta: { changes: Number(statement.run(...args).changes) } }; },
          };
        },
      };
    },
    async batch(statements: Array<{ run(): Promise<{ meta: { changes: number } }> }>) {
      sql.exec("BEGIN");
      try {
        const results = await Promise.all(statements.map(statement => statement.run()));
        sql.exec("COMMIT");
        return results;
      } catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
  } as unknown as D1Database;
  return { sql, db };
}

test("CloudKit binds the exact private container, preserves a rotated response header after body failure, and rejects redirects", async t => {
  const saved: Array<[string | null, SessionDisconnectReason | undefined]> = [];
  const sent: (string | null)[] = [];
  const replies = [
    new Response(JSON.stringify({ ok: true, ckWebAuthToken: "rotated1" }), { status: 200 }),
    new Response(JSON.stringify({ serverErrorCode: "CONFLICT" }), { status: 409, headers: { "X-Apple-CloudKit-Web-Auth-Token": "rotated2" } }),
    new Response("unreadable body", { status: 503, headers: { "X-Apple-CloudKit-Web-Auth-Token": "rotated3" } }),
    Response.json({ ok: true }, { headers: { "X-Apple-CloudKit-Web-Auth-Token": "rotated4" } }),
    Response.redirect("https://untrusted.example/", 302),
  ];
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    assert.equal(input.origin, "https://api.apple-cloudkit.com");
    assert.match(input.pathname, /\/iCloud\.com\.significanthobbies\.anchor\/production\/private\//u);
    assert.equal(init.redirect, "manual");
    assert.equal(new Headers(init.headers).get("Origin"), product.origin);
    sent.push(input.searchParams.get("ckWebAuthToken"));
    return replies.shift()!;
  });
  const client = new CloudKitClient(product, "api-token", "initial", async (token, reason) => { saved.push([token, reason]); },
    () => { throw new Error("synthetic diagnostic observer failure"); });
  assert.deepEqual(await client.request("zones/list"), { ok: true });
  await assert.rejects(client.request("records/modify", {}), (error: CloudKitError) => error.code === "conflict");
  await assert.rejects(client.request("zones/list"), (error: CloudKitError) => error.code === "upstream_error");
  assert.deepEqual(await client.request("zones/list"), { ok: true });
  await assert.rejects(client.request("zones/list"), (error: CloudKitError) => error.code === "upstream_error");
  await assert.rejects(client.request("zones/list"), (error: CloudKitError) => error.code === "reconnect_required");
  assert.deepEqual(sent, ["initial", "rotated1", "rotated2", "rotated3", "rotated4"]);
  assert.deepEqual(saved, [["rotated1", undefined], ["rotated2", undefined], ["rotated3", undefined], ["rotated4", undefined], [null, "request_interrupted"]]);
});

test("CloudKit records only bounded disconnect reasons and never retries an ambiguous credential", async t => {
  const cases: Array<{ response: () => Response; reason: SessionDisconnectReason; code: string }> = [
    { response: () => Response.json({ serverErrorCode: "AUTHENTICATION_FAILED" }, { status: 401, headers: { "X-Apple-CloudKit-Web-Auth-Token": "ignore" } }), reason: "apple_authentication_rejected", code: "reconnect_required" },
    { response: () => new Response("unreadable", { status: 421 }), reason: "apple_authentication_rejected", code: "reconnect_required" },
    { response: () => Response.json({ serverErrorCode: "AUTHENTICATION_REQUIRED", ckWebAuthToken: "ignore" }), reason: "apple_authentication_rejected", code: "reconnect_required" },
    { response: () => Response.json({ serverErrorCode: "AUTHENTICATION_FAILED", ckWebAuthToken: "ignore" }), reason: "apple_authentication_rejected", code: "reconnect_required" },
    { response: () => Response.json({ ok: true }), reason: "replacement_token_missing", code: "reconnect_required" },
    { response: () => new Response("unreadable", { status: 500 }), reason: "response_unusable", code: "upstream_error" },
    { response: () => { throw new Error("transport stopped"); }, reason: "request_interrupted", code: "upstream_error" },
  ];
  let response: () => Response, calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return response(); });
  for (const scenario of cases) {
    response = scenario.response;
    const saved: Array<[string | null, SessionDisconnectReason | undefined]> = [];
    const client = new CloudKitClient(product, "api-token", "initial", async (token, reason) => { saved.push([token, reason]); },
      () => { throw new Error("synthetic diagnostic observer failure"); });
    const before = calls;
    await assert.rejects(client.request("zones/list"), (error: CloudKitError) => error.code === scenario.code);
    await assert.rejects(client.request("zones/list"), (error: CloudKitError) => error.code === "reconnect_required");
    assert.equal(calls, before + 1);
    assert.deepEqual(saved, [[null, scenario.reason]]);
  }
  // A nested record failure does not invalidate a successfully rotated session.
  assert.throws(() => checkCloudKitError({ serverErrorCode: "AUTHENTICATION_FAILED" }),
    (error: CloudKitError) => error.code === "upstream_error");
  response = () => Response.json({ ckWebAuthToken: "rotated" });
  const client = new CloudKitClient(product, "api-token", "initial", async () => { throw new Error("storage failed"); });
  const before = calls;
  await assert.rejects(client.request("zones/list"), /storage failed/u);
  await assert.rejects(client.request("zones/list"), (error: CloudKitError) => error.code === "reconnect_required");
  assert.equal(calls, before + 1);
});

test("CloudKit never sends the same one-time credential in concurrent calls", async t => {
  let complete!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { complete = resolve; });
  let requests = 0;
  t.mock.method(globalThis, "fetch", async () => { requests++; return pending; });
  const client = new CloudKitClient(product, "api-token", "initial", async () => {});
  const first = client.request("zones/list");
  await assert.rejects(client.request("zones/list"), (error: CloudKitError) => error.code === "busy");
  assert.equal(requests, 1);
  complete(Response.json({ ok: true, ckWebAuthToken: "rotated" }));
  assert.deepEqual(await first, { ok: true });
});

test("MCP bearer and browser PKCE identity must match the exact product and user; permission claims cannot grant writes", async t => {
  const keyPair = await generateKeyPair("RS256");
  const publicKey = async () => keyPair.publicKey;
  const sign = (claims: Record<string, unknown>, audience: string, who = subject) =>
    new SignJWT(claims).setProtectedHeader({ alg: "RS256" }).setIssuer(issuer).setAudience(audience)
      .setSubject(who).setIssuedAt().setExpirationTime("5m").sign(keyPair.privateKey);
  const readOnly = await sign({ scope: "anchor.read anchor.write", permissions: ["anchor.read", "anchor.icloud.write"] }, product.audience);
  assert.deepEqual(await verifyProductGrant(new Request(product.origin, { headers: { Authorization: `Bearer ${readOnly}` } }), product, env, publicKey), { subject, write: false });
  const wrongAudience = await sign({ scope: "anchor.read anchor.write" }, "https://other.example/mcp");
  await assert.rejects(verifyProductGrant(new Request(product.origin, { headers: { Authorization: `Bearer ${wrongAudience}` } }), product, env, publicKey));
  const browser = "a".repeat(64);
  const state = "b".repeat(64);
  const authorization = new URL(await browserAuthorizationURL(product, env, browser, state));
  assert.equal(authorization.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorization.searchParams.get("state"), state);
  const nonce = authorization.searchParams.get("nonce")!;
  let signed = await sign({ nonce }, env.AUTH0_BROWSER_CLIENT_ID);
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    assert.equal(input.href, issuer + "oauth/token");
    assert.equal(init.redirect, "manual");
    const form = new URLSearchParams(String(init.body));
    const verifier = form.get("code_verifier");
    assert.ok(verifier);
    const challenge = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))).toString("base64url");
    assert.equal(challenge, authorization.searchParams.get("code_challenge"));
    return Response.json({ id_token: signed });
  });
  assert.equal(await exchangeBrowserIdentity(product, env, browser, "code", subject, publicKey), subject);
  signed = await sign({ nonce }, env.AUTH0_BROWSER_CLIENT_ID, otherSubject);
  await assert.rejects(exchangeBrowserIdentity(product, env, browser, "code", subject, publicKey));
  signed = await sign({ nonce: "wrong" }, env.AUTH0_BROWSER_CLIENT_ID);
  await assert.rejects(exchangeBrowserIdentity(product, env, browser, "code", subject, publicKey));
});

test("pairing is product-scoped, browser-identity-bound, single-use, owner-pinned and token rotation leased", async t => {
  const { sql, db } = await database();
  const shared = { ICLOUD_DB: db, CLOUDKIT_API_TOKEN: "synthetic-api", ICLOUD_SESSION_SECRET: "synthetic-secret-for-separate-product-sessions" };
  const a = new ICloudSessions(product, shared);
  const b = new ICloudSessions({ ...product, id: "another", container: "iCloud.other.app" }, shared);
  let counter = 0, rejectApple = false, now = Date.now();
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    if (!input.searchParams.has("ckWebAuthToken")) return Response.json({
      serverErrorCode: "AUTHENTICATION_REQUIRED", redirectURL: "https://idmsa.apple.com/auth?fixture=true",
    }, { status: 421 });
    if (rejectApple) return Response.json({ serverErrorCode: "AUTHENTICATION_REQUIRED" }, { status: 421 });
    return Response.json({ userRecordName: "apple-owner-a" }, { headers: { "X-Apple-CloudKit-Web-Auth-Token": `rotated-${++counter}` } });
  });
  async function pair(sessions: ICloudSessions, who: string) {
    const started = await sessions.begin(who);
    const ticket = new URL(started.url).searchParams.get("ticket")!;
    const opened = await sessions.open(ticket);
    await assert.rejects(sessions.open(ticket));
    assert.deepEqual(await sessions.claimOAuthCallback(opened.browser, opened.state), { subject: who, purpose: "connect" });
    await assert.rejects(sessions.claimOAuthCallback(opened.browser, opened.state));
    await assert.rejects(sessions.verifyBrowser(opened.browser, who === subject ? otherSubject : subject));
    await sessions.verifyBrowser(opened.browser, who);
    const staged = await sessions.stageApple(opened.browser, "token");
    await sessions.finish(opened.browser, staged.confirmation);
    await assert.rejects(sessions.finish(opened.browser, staged.confirmation));
  }
  await pair(a, subject);
  assert.equal((await a.status(subject)).connected, true);
  assert.equal((await b.status(subject)).connected, false);
  await assert.rejects(pair(a, otherSubject)); // same Apple owner cannot attach to a different subject
  await pair(b, subject); // same iCloud identity can use another product independently
  assert.equal((await b.status(subject)).connected, true);
  assert.equal((await a.status(otherSubject)).connected, false);
  const serialized = JSON.stringify(sql.prepare("SELECT encrypted_token FROM icloud_sessions").all());
  assert.ok(!serialized.includes("rotated-"));
  await a.withSession(subject, async client => {
    await assert.rejects(a.withSession(subject, async () => true), (error: CloudKitError) => error.code === "busy");
    await client.currentAccount();
  });
  assert.equal((await a.status(subject)).busy, false);
  const latest = new Date(now).toISOString();
  now += 1_000;
  rejectApple = true;
  await assert.rejects(a.withSession(subject, client => client.currentAccount()), (error: CloudKitError) => error.code === "reconnect_required");
  assert.deepEqual(await a.status(subject), { connected: false, busy: false, lastTokenUpdatedAt: latest,
    disconnectedAt: new Date(now).toISOString(), disconnectReason: "apple_authentication_rejected" });
  await assert.rejects(a.withSession(subject, async () => assert.fail("Rejected credential must never be reused")));
  assert.equal((await a.status(otherSubject)).disconnectReason, "not_paired");
  assert.equal((await b.status(subject)).connected, true);
  rejectApple = false;
  await assert.rejects(pair(a, otherSubject)); // the original Apple owner pin survives expiry
  now += 1_000;
  await pair(a, subject);
  assert.deepEqual(await a.status(subject), { connected: true, busy: false,
    lastTokenUpdatedAt: new Date(now).toISOString(), disconnectedAt: null, disconnectReason: null });
  const revoke = await a.begin(subject, "disconnect");
  const opened = await a.open(new URL(revoke.url).searchParams.get("ticket")!, "disconnect");
  const identity = await a.claimOAuthCallback(opened.browser, opened.state);
  assert.equal(await a.verifyBrowser(opened.browser, identity.subject, identity.purpose), null);
  await a.finishDisconnect(opened.browser);
  await assert.rejects(a.finishDisconnect(opened.browser));
  assert.equal((await a.status(subject)).connected, false);
  assert.equal((await b.status(subject)).connected, true);
});

test("session diagnostics migration preserves existing owner pins and reports unknown history and stale leases", async () => {
  const { sql, db } = await database(sql => {
    const insert = sql.prepare("INSERT INTO icloud_sessions (product, subject, apple_owner, encrypted_token, lease_id, lease_until) VALUES (?, ?, ?, ?, ?, ?)");
    insert.run(product.id, subject, "apple-owner-a", null, null, 0);
    insert.run(product.id, otherSubject, "apple-owner-b", "legacy-ciphertext", "stale-fixture-lease", 1);
  });
  const sessions = new ICloudSessions(product, { ICLOUD_DB: db, CLOUDKIT_API_TOKEN: "synthetic-api", ICLOUD_SESSION_SECRET: "synthetic-secret-for-separate-product-sessions" });
  assert.deepEqual(await sessions.status(subject), { connected: false, busy: false, lastTokenUpdatedAt: null,
    disconnectedAt: null, disconnectReason: "unknown" });
  assert.deepEqual(await sessions.status(otherSubject), { connected: false, busy: false, lastTokenUpdatedAt: null,
    disconnectedAt: new Date(1).toISOString(), disconnectReason: "lease_expired" });
  await assert.rejects(sessions.withSession(otherSubject, async () => assert.fail("Stale lease cannot be reclaimed")));
  sql.prepare("UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE subject = ?").run(otherSubject);
  await assert.rejects(sessions.withSession(otherSubject, async () => assert.fail("Unreadable credential cannot be used")),
    (error: CloudKitError) => error.code === "reconnect_required");
  assert.equal((await sessions.status(otherSubject)).disconnectReason, "credential_unreadable");
  assert.equal((await sessions.status(subject)).disconnectReason, "unknown");
  assert.equal(sql.prepare("SELECT count(*) AS count FROM icloud_sessions WHERE apple_owner IN ('apple-owner-a', 'apple-owner-b')").get()?.count, 2);
});

test("native-device migration keeps the original browser ciphertext usable with its original API identifier", async t => {
  const secret = "synthetic-secret-for-separate-product-sessions";
  const token = "legacy-browser-token";
  const encoder = new TextEncoder();
  // Encode a pre-0004 browser credential using the original HKDF/AAD, without
  // depending on the changed source-selector encryption helper.
  const source = await crypto.subtle.importKey("raw", encoder.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey({
    name: "HKDF", hash: "SHA-256", salt: encoder.encode(`fleet-icloud-mcp-v1:${product.id}:${product.container}`),
    info: encoder.encode("apple-web-auth-token"),
  }, source, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(subject) }, key, encoder.encode(token));
  const original = JSON.stringify([Array.from(iv), Array.from(new Uint8Array(ciphertext))]);
  const { sql, db } = await database(sql => {
    sql.prepare("INSERT INTO icloud_sessions (product, subject, apple_owner, encrypted_token) VALUES (?, ?, ?, ?)")
      .run(product.id, subject, "apple-owner-a", original);
  });
  assert.deepEqual({ ...sql.prepare("SELECT encrypted_token, credential_source FROM icloud_sessions WHERE product = ? AND subject = ?").get(product.id, subject) },
    { encrypted_token: original, credential_source: "browser" });
  t.mock.method(globalThis, "fetch", async (input: URL) => {
    assert.equal(input.searchParams.get("ckAPIToken"), "synthetic-browser-api");
    assert.equal(input.searchParams.get("ckWebAuthToken"), token);
    return Response.json({ userRecordName: "apple-owner-a" }, { headers: { "X-Apple-CloudKit-Web-Auth-Token": "rotated-browser-token" } });
  });
  const sessions = new ICloudSessions(product, { ICLOUD_DB: db, CLOUDKIT_API_TOKEN: "synthetic-browser-api",
    ICLOUD_NATIVE_API_TOKEN: "synthetic-native-api", ICLOUD_SESSION_SECRET: secret });
  assert.equal((await sessions.withSession(subject, client => client.currentAccount())).owner, "apple-owner-a");
  assert.equal((await sessions.status(subject)).connected, true);
});

test("the browser requirement migration backfills only an exact 403 refusal and preserves pins and credentials", async t => {
  const { sql } = await database(undefined, prior => {
    const insert = prior.prepare(`INSERT INTO icloud_sessions (product, subject, apple_owner, encrypted_token,
      native_attempt_at, native_apple_http_status, native_apple_error) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    insert.run("anchor", subject, "fixture-apple-a", "fixture-ciphertext-a", 1234, 403, "PRIVATE_DB_ACCESS_DISABLED");
    insert.run("calorie", subject, "fixture-apple-a", "fixture-ciphertext-b", 1235, 500, "PRIVATE_DB_ACCESS_DISABLED");
    insert.run("anchor", otherSubject, "fixture-apple-b", null, 1236, 403, "ACCESS_DENIED");
  });
  t.after(() => sql.close());
  const rows = sql.prepare(`SELECT product, subject, apple_owner, encrypted_token, native_browser_required_at
    FROM icloud_sessions ORDER BY product, subject`).all().map(row => ({ ...row }));
  assert.deepEqual(rows, [
    { product: "anchor", subject, apple_owner: "fixture-apple-a", encrypted_token: "fixture-ciphertext-a", native_browser_required_at: 1234 },
    { product: "anchor", subject: otherSubject, apple_owner: "fixture-apple-b", encrypted_token: null, native_browser_required_at: null },
    { product: "calorie", subject, apple_owner: "fixture-apple-a", encrypted_token: "fixture-ciphertext-b", native_browser_required_at: null },
  ]);
});

test("companion HTTP authenticates the bearer, binds browser forms and enforces independent iCloud write consent", async t => {
  const { db } = await database();
  const keyPair = await generateKeyPair("RS256");
  const workerEnv = { ...env, AUTH0_ISSUER: "https://companion-fixture.auth0.com/", ICLOUD_DB: db,
    CLOUDKIT_API_TOKEN: "synthetic-api", ICLOUD_SESSION_SECRET: "synthetic-secret-for-separate-product-sessions", ICLOUD_WRITES_ENABLED: "0",
    ICLOUD_QUALIFICATION_SUBJECT: "", ICLOUD_QUALIFICATION_GROUPS: "" };
  const jwk = { ...await exportJWK(keyPair.publicKey), kid: "fixture", alg: "RS256", use: "sig" };
  t.mock.method(globalThis, "fetch", async (input: URL | Request | string) => {
    assert.equal(String(input), workerEnv.AUTH0_ISSUER + ".well-known/jwks.json");
    return Response.json({ keys: [jwk] });
  });
  const sign = (scope: string, who = subject) => new SignJWT({ scope }).setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(workerEnv.AUTH0_ISSUER).setAudience(product.audience).setSubject(who)
    .setIssuedAt().setExpirationTime("5m").sign(keyPair.privateKey);
  const legacy = await sign("anchor.read anchor.write");
  const full = await sign("anchor.read anchor.icloud.write");
  const worker = createPrivateICloudWorker(product, anchorTools);
  const rpc = (method: string, name?: string, token?: string, args: unknown = name === "disconnect_icloud" ? { confirm: true } : {}) => worker.fetch(new Request(product.origin + "/mcp", {
    method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name, arguments: args } }),
  }), workerEnv);
  assert.equal((await rpc("tools/list")).status, 401);
  const readTools = await (await rpc("tools/list", undefined, full)).text();
  assert.ok(readTools.includes("connect_icloud"));
  assert.ok(!readTools.includes('"name":"anchor_create_tag"'));
  assert.match(await (await rpc("tools/call", "disconnect_icloud", full)).text(), /insufficient_scope/u);
  workerEnv.ICLOUD_WRITES_ENABLED = "qualification";
  assert.ok(!(await (await rpc("tools/list", undefined, full)).text()).includes('"name":"anchor_create_tag"'));
  workerEnv.ICLOUD_QUALIFICATION_SUBJECT = subject;
  const otherFull = await sign("anchor.read anchor.icloud.write", otherSubject);
  assert.ok(!(await (await rpc("tools/list", undefined, otherFull)).text()).includes('"name":"anchor_create_tag"'));
  assert.match(await (await rpc("tools/call", "disconnect_icloud", otherFull)).text(), /insufficient_scope/u);
  assert.match(await (await rpc("tools/list", undefined, legacy)).text(), /anchor_create_tag/u);
  assert.match(await (await rpc("tools/call", "disconnect_icloud", legacy)).text(), /insufficient_scope/u);
  assert.match(await (await rpc("tools/call", "disconnect_icloud", full)).text(), /"connected":false/u);
  workerEnv.ICLOUD_WRITES_ENABLED = "1";
  assert.match(await (await rpc("tools/list", undefined, legacy)).text(), /anchor_create_tag/u);
  assert.match(await (await rpc("tools/list", undefined, otherFull)).text(), /anchor_create_tag/u);
  const otherLegacy = await sign("anchor.read anchor.write", otherSubject);
  const tag = { id: tagId, name: "Fixture", confirm: true };
  assert.match(await (await rpc("tools/call", "anchor_create_tag", otherLegacy, tag)).text(), /insufficient_scope/u);
  assert.match(await (await rpc("tools/call", "anchor_create_tag", otherFull, { ...tag, confirm: false })).text(), /invalid_input/u);
  assert.match(await (await rpc("tools/call", "anchor_create_tag", otherFull, tag)).text(), /reconnect_required/u);
  assert.match(await (await rpc("tools/call", "disconnect_icloud", legacy)).text(), /insufficient_scope/u);
  assert.match(await (await rpc("tools/call", "disconnect_icloud", full)).text(), /"connected":false/u);

  // General saved-tag writes remain open to every independently paired and
  // consented subject. New groups are independently owner-qualified.
  const metadataTools = ["anchor_create_project", "anchor_update_project", "anchor_create_goal", "anchor_update_goal"];
  const commandTools = ["anchor_list_devices", "anchor_queue_command", "anchor_get_command_status"];
  const groupTools = [...metadataTools, ...commandTools];
  for (const name of groupTools) {
    assert.match(await (await rpc("tools/call", name, full)).text(), /insufficient_scope/u);
  }
  workerEnv.ICLOUD_QUALIFICATION_GROUPS = "anchor-metadata";
  const metadataOwnerTools = await (await rpc("tools/list", undefined, full)).text();
  const metadataOtherTools = await (await rpc("tools/list", undefined, otherFull)).text();
  assert.match(metadataOtherTools, /anchor_update_tag/u);
  for (const name of metadataTools) {
    assert.ok(metadataOwnerTools.includes(`"name":"${name}"`));
    assert.ok(!metadataOtherTools.includes(`"name":"${name}"`));
    assert.match(await (await rpc("tools/call", name, otherFull)).text(), /insufficient_scope/u);
    assert.match(await (await rpc("tools/call", name, legacy)).text(), /insufficient_scope/u);
  }
  for (const name of commandTools) {
    assert.ok(!metadataOwnerTools.includes(`"name":"${name}"`));
    assert.match(await (await rpc("tools/call", name, full)).text(), /insufficient_scope/u);
  }
  assert.match(await (await rpc("tools/call", "anchor_create_project", full, { ...tag, confirm: false })).text(), /invalid_input/u);
  assert.match(await (await rpc("tools/call", "anchor_create_project", full, tag)).text(), /reconnect_required/u);

  // Command qualification is separate and its reads remain owner-restricted.
  workerEnv.ICLOUD_QUALIFICATION_GROUPS = "anchor-commands";
  const commandOwnerTools = await (await rpc("tools/list", undefined, full)).text();
  const commandOtherTools = await (await rpc("tools/list", undefined, otherFull)).text();
  for (const name of commandTools) {
    assert.ok(commandOwnerTools.includes(`"name":"${name}"`));
    assert.ok(!commandOtherTools.includes(`"name":"${name}"`));
    assert.match(await (await rpc("tools/call", name, otherFull)).text(), /insufficient_scope/u);
  }
  for (const name of metadataTools) assert.ok(!commandOwnerTools.includes(`"name":"${name}"`));
  const command = { id: tagId, targetDeviceID: tagId, expectedSessionID: null, action: "start_focus", args: { intent: "Fixture", minutes: 1 }, confirm: true };
  assert.match(await (await rpc("tools/call", "anchor_queue_command", legacy, command)).text(), /insufficient_scope/u);
  assert.match(await (await rpc("tools/call", "anchor_queue_command", full, command)).text(), /reconnect_required/u);
  assert.match(await (await rpc("tools/call", "anchor_list_devices", legacy)).text(), /reconnect_required/u);
  workerEnv.ICLOUD_WRITES_ENABLED = "0";
  const commandReadTools = await (await rpc("tools/list", undefined, full)).text();
  assert.match(commandReadTools, /anchor_list_devices/u);
  assert.ok(!commandReadTools.includes('"name":"anchor_queue_command"'));
  assert.match(await (await rpc("tools/call", "anchor_queue_command", full, command)).text(), /insufficient_scope/u);
  workerEnv.ICLOUD_QUALIFICATION_SUBJECT = "";
  assert.ok(!(await (await rpc("tools/list", undefined, full)).text()).includes('"name":"anchor_list_devices"'));
  workerEnv.ICLOUD_WRITES_ENABLED = "1";
  workerEnv.ICLOUD_QUALIFICATION_GROUPS = "";
  workerEnv.ICLOUD_QUALIFICATION_SUBJECT = subject;

  const link = await (await rpc("tools/call", "connect_icloud", legacy)).json() as { result: { structuredContent: { item: { url: string } } } };
  const ticket = new URL(link.result.structuredContent.item.url).searchParams.get("ticket")!;
  const form = await worker.fetch(new Request(link.result.structuredContent.item.url), workerEnv);
  assert.match(await form.text(), /Keep me signed in<\/strong> on the Apple sign-in page for up to two weeks of access\. Otherwise the Apple session expires after 30 minutes\./u);
  assert.match(form.headers.get("Content-Security-Policy") ?? "", /form-action 'self' https:\/\/companion-fixture\.auth0\.com https:\/\/accounts\.google\.com/u);
  const submit = (origin: string) => worker.fetch(new Request(product.origin + "/icloud/connect", {
    method: "POST", headers: { Origin: origin }, body: new URLSearchParams({ ticket }),
  }), workerEnv);
  assert.equal((await submit("https://evil.example")).status, 403);
  const redirect = await submit(product.origin);
  assert.equal(redirect.status, 303);
  assert.match(redirect.headers.get("Set-Cookie") ?? "", /__Host-anchor-icloud-pairing=.*Path=\/; Secure; HttpOnly; SameSite=Lax/u);
  assert.equal(new URL(redirect.headers.get("Location")!).origin, "https://companion-fixture.auth0.com");
  assert.equal((await submit(product.origin)).status, 400);
});

test("Anchor reads only whitelisted fields and confirmed tag creation/archive uses the native zone and optimistic version", async t => {
  let row: Record<string, unknown> | undefined;
  let version = 0;
  let counter = 0;
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const respond = (data: object) => Response.json(data, { headers: { "X-Apple-CloudKit-Web-Auth-Token": `next-${++counter}` } });
    if (input.pathname.endsWith("changes/zone")) {
      assert.equal(body.zones[0].zoneID.zoneName, zoneID.zoneName);
      assert.deepEqual(body.zones[0].desiredRecordTypes, ["CD_SavedTag"]);
      assert.ok(!body.zones[0].desiredKeys.some((key: string) => /note|keywords|payload|continuity/i.test(key)));
      return respond({ zones: [{ zoneID, moreComing: false, records: [
        ...(row ? [row] : []), { recordType: "CD_Distraction", fields: { CD_note: { value: "must-not-egress" } } },
      ] }] });
    }
    if (input.pathname.endsWith("records/modify")) {
      assert.equal(body.atomic, true);
      assert.equal(body.zoneID.zoneName, zoneID.zoneName);
      const operation = body.operations[0];
      if (operation.operationType === "create") {
        assert.equal(operation.record.recordType, "CD_SavedTag");
        assert.notEqual(operation.record.recordName, tagId.toUpperCase());
        assert.equal(operation.record.fields.CD_id.value, tagId.toUpperCase());
      } else {
        assert.equal(operation.operationType, "update");
        assert.equal(operation.record.recordChangeTag, String(version));
      }
      row = { ...operation.record, recordType: "CD_SavedTag", zoneID, recordChangeTag: String(++version),
        fields: { ...(row?.fields as object | undefined), ...operation.record.fields, CD_note: { value: "must-not-egress" } } };
      return respond({ records: [row] });
    }
    throw new Error("Unexpected CloudKit endpoint");
  });
  const client = new CloudKitClient(product, "api", "token", async () => {});
  const sessions = { withSession: async (_who: string, run: (client: CloudKitClient, owner: string) => Promise<object>) => run(client, zoneID.ownerRecordName) } as unknown as ICloudSessions;
  const context = { sessions, subject };
  await assert.rejects(anchorTools.anchor_create_tag.call(context, { id: tagId, name: "Fixture", confirm: false }));
  const created = await anchorTools.anchor_create_tag.call(context, { id: tagId, name: "Fixture", confirm: true });
  assert.equal(JSON.stringify(created).includes("must-not-egress"), false);
  assert.deepEqual(await anchorTools.anchor_create_tag.call(context, { id: tagId, name: "Fixture", confirm: true }), created);
  await assert.rejects(anchorTools.anchor_update_tag.call(context, { id: tagId, expectedVersion: "stale", confirm: true, archived: true }));
  const archived = await anchorTools.anchor_update_tag.call(context, { id: tagId, expectedVersion: "1", archived: true, confirm: true });
  assert.match(JSON.stringify(archived), /archivedAt/u);
  assert.equal(JSON.stringify(archived).includes("must-not-egress"), false);
});

test("gateway activation preserves the legacy Anchor route and does not infer iCloud write consent from the old marker", () => {
  const legacy = HOSTED_ROUTES["/anchor/mcp"]!;
  assert.equal(legacy.kind, "native");
  const unchanged = routeForActivation(legacy, ["anchor"]);
  assert.equal(unchanged.kind, "native");
  assert.equal(unchanged.upstreamUrl, legacy.upstreamUrl);
  const read = routeForActivation(legacy, ["anchor", "anchor-icloud-read"]);
  assert.equal(read.kind, "native");
  assert.equal(read.upstreamUrl, "https://anchor-icloud-mcp.sarthakagrawal927.workers.dev/mcp");
  assert.equal(read.kind === "native" && read.upstreamTimeoutMs, 45_000);
  assert.equal(read.writeScope, undefined);
  assert.ok(read.toolScopes?.connect_icloud);
  assert.equal(read.toolScopes?.anchor_create_tag, undefined);
  const write = routeForActivation(legacy, ["anchor", "anchor-icloud-read", "anchor-icloud"]);
  assert.deepEqual(write.toolScopes?.anchor_create_tag, ["anchor.read", "anchor.icloud.write"]);
  const base = ["anchor", "anchor-icloud-read", "anchor-icloud"];
  const metadata = routeForActivation(legacy, [...base, "anchor-icloud-metadata"]);
  assert.deepEqual(metadata.toolScopes?.anchor_create_project, ["anchor.read", "anchor.icloud.write"]);
  assert.deepEqual(metadata.toolScopes?.anchor_update_goal, ["anchor.read", "anchor.icloud.write"]);
  assert.equal(metadata.toolScopes?.anchor_queue_command, undefined);
  assert.equal(metadata.toolScopes?.anchor_list_devices, undefined);
  assert.equal(write.toolScopes?.anchor_create_project, undefined);
  const commands = routeForActivation(legacy, [...base, "anchor-icloud-commands"]);
  assert.deepEqual(commands.toolScopes?.anchor_list_devices, ["anchor.read"]);
  assert.deepEqual(commands.toolScopes?.anchor_get_command_status, ["anchor.read"]);
  assert.deepEqual(commands.toolScopes?.anchor_queue_command, ["anchor.read", "anchor.icloud.write"]);
  assert.equal(commands.toolScopes?.anchor_create_project, undefined);
  assert.equal(routeForActivation(legacy, ["anchor", "anchor-icloud-read", "anchor-icloud-metadata"]).toolScopes?.anchor_create_project, undefined);
  assert.equal(routeForActivation(legacy, ["anchor", "anchor-icloud-metadata", "anchor-icloud-commands"]).toolScopes?.anchor_queue_command, undefined);
});

test("Anchor stops a long scan between pages without clearing the rotated credential and isolates duplicate IDs", async t => {
  const otherId = "12d56f8b-5af6-482d-8fe0-a0c43459f73b";
  const { db } = await database();
  const sessions = new ICloudSessions(product, { ICLOUD_DB: db, CLOUDKIT_API_TOKEN: "synthetic-api", ICLOUD_SESSION_SECRET: "synthetic-secret-for-separate-product-sessions" });
  let time = Date.now(), requests = 0, pagesRemaining = Infinity, pageLatencyMs = 5_000;
  t.mock.method(Date, "now", () => time);
  const record = (id: string, name: string) => ({ recordName: name, recordChangeTag: "1", recordType: "CD_SavedTag", zoneID,
    fields: { CD_entityName: { value: "SavedTag" }, CD_id: { value: id }, CD_name: { value: name } } });
  t.mock.method(globalThis, "fetch", async (input: URL, init: RequestInit) => {
    const reply = (data: object) => Response.json(data, { headers: { "X-Apple-CloudKit-Web-Auth-Token": `next-${++requests}` } });
    if (input.pathname.endsWith("users/current")) {
      if (!input.searchParams.has("ckWebAuthToken")) return Response.json({ serverErrorCode: "AUTHENTICATION_REQUIRED", redirectURL: "https://idmsa.apple.com/auth" });
      return reply({ userRecordName: zoneID.ownerRecordName });
    }
    if (input.pathname.endsWith("records/modify")) {
      const operation = JSON.parse(String(init.body)).operations[0];
      assert.equal(operation.operationType, "update");
      assert.equal(operation.record.recordName, "unique");
      assert.equal(operation.record.recordChangeTag, "1");
      const archivedAt = operation.record.fields.CD_archivedAt;
      assert.equal(archivedAt.value, time);
      time += 8_000;
      const updated = record(otherId, "unique");
      return reply({ records: [{ ...updated, recordChangeTag: "2", fields: { ...updated.fields, CD_archivedAt: archivedAt } }] });
    }
    assert.ok(input.pathname.endsWith("changes/zone"));
    time += pageLatencyMs;
    if (--pagesRemaining > 0) {
      return reply({ zones: [{ zoneID, moreComing: true, syncToken: "next-page", records: [] }] });
    }
    return reply({ zones: [{ zoneID, moreComing: false, records: [record(tagId, "duplicate-a"), record(tagId, "duplicate-b"), record(otherId, "unique")] }] });
  });
  const ticket = await sessions.begin(subject);
  const opened = await sessions.open(new URL(ticket.url).searchParams.get("ticket")!);
  await sessions.claimOAuthCallback(opened.browser, opened.state);
  await sessions.verifyBrowser(opened.browser, subject);
  const staged = await sessions.stageApple(opened.browser, "initial");
  await sessions.finish(opened.browser, staged.confirmation);
  const context = { sessions, subject };
  // A representative live scan was 12 pages taking about 15.5 seconds.
  pageLatencyMs = 1_300;
  pagesRemaining = 12;
  const beforeRead = requests;
  const read = await anchorTools.anchor_get_record.call(context, { type: "savedTag", id: otherId });
  assert.equal((read as { id: string }).id, otherId.toUpperCase());
  assert.equal(requests - beforeRead, 12);
  assert.deepEqual(await sessions.status(subject), { connected: true, busy: false,
    lastTokenUpdatedAt: new Date(time).toISOString(), disconnectedAt: null, disconnectReason: null });

  // The last page may start just before the scan cutoff, and the subsequent
  // write may need its full Apple request timeout before releasing the lease.
  pagesRemaining = 4;
  pageLatencyMs = 6_500;
  const beforeWrite = requests;
  const startWrite = time;
  const updated = await anchorTools.anchor_update_tag.call(context, { id: otherId, expectedVersion: "1", archived: true, confirm: true });
  assert.equal((updated as { version: string }).version, "2");
  assert.equal(requests - beforeWrite, 5);
  assert.equal(time - startWrite, 34_000);
  assert.deepEqual(await sessions.status(subject), { connected: true, busy: false,
    lastTokenUpdatedAt: new Date(time).toISOString(), disconnectedAt: null, disconnectReason: null });

  pagesRemaining = Infinity;
  pageLatencyMs = 5_000;
  const beforeLimit = requests;
  await assert.rejects(anchorTools.anchor_get_record.call(context, { type: "savedTag", id: tagId }), (error: CloudKitError) => error.code === "scan_limit");
  assert.equal(requests - beforeLimit, 4);
  assert.deepEqual(await sessions.status(subject), { connected: true, busy: false,
    lastTokenUpdatedAt: new Date(time).toISOString(), disconnectedAt: null, disconnectReason: null });
  pagesRemaining = 1;
  await assert.rejects(anchorTools.anchor_get_record.call(context, { type: "savedTag", id: tagId }), (error: CloudKitError) => error.code === "conflict");
  await assert.rejects(anchorTools.anchor_update_tag.call(context, { id: tagId, expectedVersion: "1", archived: true, confirm: true }), (error: CloudKitError) => error.code === "conflict");
  const unique = await anchorTools.anchor_get_record.call(context, { type: "savedTag", id: otherId });
  assert.equal((unique as { id: string }).id, otherId.toUpperCase());
});
