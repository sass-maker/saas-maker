import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { type CloudKitProduct } from "../private-icloud/cloudkit.js";
import { NativeICloudDevices } from "../private-icloud/device.js";
import { ICloudSessions, digest } from "../private-icloud/session.js";
import { createPrivateICloudWorker } from "../private-icloud/worker.js";
import { HOSTED_ROUTES, routeForActivation } from "../hosted.js";

const product: CloudKitProduct = {
  id: "calorie", displayName: "Calorie", container: "iCloud.com.significanthobbies.calorie",
  origin: "https://fixture-calorie.example", audience: "https://mcp.example/calorie/mcp",
  readScope: "calorie.read", writeScope: "calorie.write",
};
const otherProduct: CloudKitProduct = {
  ...product, id: "anchor", container: "iCloud.com.significanthobbies.anchor",
  origin: "https://fixture-anchor.example", audience: "https://mcp.example/anchor/mcp",
};
const subject = "google-oauth2|fixture-a", otherSubject = "google-oauth2|fixture-b";
const owner = "apple-fixture-a", otherOwner = "apple-fixture-b";
const browserAPI = "synthetic-browser-api-id", nativeAPI = "synthetic-native-api-id";

function database() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys = ON");
  const migrations = new URL("../../private-icloud/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) {
    sql.exec(readFileSync(new URL(file, migrations), "utf8"));
  }
  const db = {
    prepare(query: string) {
      const statement = sql.prepare(query);
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async first() { return statement.get(...args) ?? null; },
            async all() { return { results: statement.all(...args) }; },
            async run() { return { meta: { changes: Number(statement.run(...args).changes) } }; },
          };
        },
      };
    },
    async batch(statements: Array<{ run(): Promise<{ meta: { changes: number } }> }>) {
      sql.exec("BEGIN");
      try {
        const result = await Promise.all(statements.map(statement => statement.run()));
        sql.exec("COMMIT");
        return result;
      } catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
  } as unknown as D1Database;
  return { sql, db };
}

function count(sql: DatabaseSync, table: "icloud_devices" | "icloud_device_enrollments" | "icloud_device_replays") {
  return Number(sql.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count);
}

async function signer() {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("base64url");
  return {
    publicKey,
    async sign(purpose: "enroll" | "renew" | "revoke", deviceId: string, challenge: string, token = "", selected = product) {
      const message = new TextEncoder().encode(`fleet-icloud-device-v1\n${selected.id}\n${purpose}\n${deviceId}\n${challenge}\n${await digest(token)}`);
      return Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, message)).toString("base64url");
    },
  };
}

let fixture = 0;
async function setup(t: TestContext) {
  const { sql, db } = database();
  t.after(() => sql.close());
  const key = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(key.publicKey), kid: "fixture", alg: "RS256" };
  const env = {
    ICLOUD_DB: db, CLOUDKIT_API_TOKEN: browserAPI, ICLOUD_NATIVE_API_TOKEN: nativeAPI,
    ICLOUD_SESSION_SECRET: "synthetic-test-secret-longer-than-32-characters",
    AUTH0_ISSUER: `https://native-fixture-${++fixture}.auth0.com/`,
    AUTH0_BROWSER_CLIENT_ID: "fixture-auth-client", ICLOUD_WRITES_ENABLED: "1",
    ICLOUD_DEVICE_RENEWAL_ENABLED: "1", ICLOUD_QUALIFICATION_SUBJECT: subject,
  };
  const tokens = new Map<string, { api: string; owner: string }>();
  const requests: Array<{ api: string; owner: string }> = [];
  let next = 0;
  let failure: string | null = null;
  let rejected: { token: string; response: Response } | null = null;
  let pause: { token: string; entered: Promise<void>; enter(): void; continue: Promise<void>; resume(): void } | null = null;
  function mint(who: string, api = nativeAPI) {
    const token = `fixture-token-${++next}`;
    tokens.set(token, { api, owner: who });
    return token;
  }
  function hold(token: string) {
    let enter!: () => void, resume!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const continued = new Promise<void>(resolve => { resume = resolve; });
    pause = { token, entered, enter, continue: continued, resume };
    return { entered, resume };
  }
  t.mock.method(globalThis, "fetch", async (input: URL | Request | string) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === `${env.AUTH0_ISSUER}.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    assert.equal(url.hostname, "api.apple-cloudkit.com");
    assert.equal(url.pathname, `/database/1/${product.container}/production/private/users/current`);
    const api = url.searchParams.get("ckAPIToken") ?? "";
    const token = url.searchParams.get("ckWebAuthToken");
    if (!token) return Response.json({ serverErrorCode: "AUTHENTICATION_REQUIRED", redirectURL: "https://idmsa.apple.com/fixture" }, { status: 421 });
    const credential = tokens.get(token);
    if (!credential || credential.api !== api) return Response.json({ serverErrorCode: "AUTHENTICATION_REQUIRED" }, { status: 421 });
    tokens.delete(token);
    requests.push({ api, owner: credential.owner });
    if (pause?.token === token) {
      pause.enter();
      await pause.continue;
    }
    if (token === failure) throw new Error("Synthetic interrupted Apple request");
    if (rejected?.token === token) return rejected.response;
    return Response.json({ userRecordName: credential.owner }, { headers: { "X-Apple-CloudKit-Web-Auth-Token": mint(credential.owner, api) } });
  });
  const sessions = new ICloudSessions(product, env);
  const devices = new NativeICloudDevices(product, env);
  const worker = createPrivateICloudWorker(product, {});
  const grant = (scope: string, who = subject) => new SignJWT({ scope }).setProtectedHeader({ alg: "RS256", kid: "fixture" })
    .setIssuer(env.AUTH0_ISSUER).setAudience(product.audience).setSubject(who).setIssuedAt().setExpirationTime("5m").sign(key.privateKey);
  async function rpc(bearer: string, method: string, tool?: string, args?: object) {
    const response = await worker.fetch(new Request(product.origin + "/mcp", {
      method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name: tool, arguments: args } }),
    }), env);
    return response.json() as Promise<{ result: { tools?: Array<{ name: string }>; isError?: boolean; structuredContent?: { item?: unknown; error?: { code: string } } } }>;
  }
  async function post<T>(path: string, body: object, selectedWorker = worker, selectedProduct = product) {
    const response = await selectedWorker.fetch(new Request(selectedProduct.origin + "/icloud/device/" + path, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), env);
    return { status: response.status, data: await response.json() as T, headers: response.headers };
  }
  async function pair(who = subject, apple = owner) {
    const started = await sessions.begin(who);
    const opening = await sessions.open(new URL(started.url).searchParams.get("ticket")!);
    await sessions.claimOAuthCallback(opening.browser, opening.state);
    await sessions.verifyBrowser(opening.browser, who);
    const staged = await sessions.stageApple(opening.browser, mint(apple, browserAPI));
    await sessions.finish(opening.browser, staged.confirmation);
  }
  async function enrollment(who = subject, apple = owner, name = "Test device") {
    const device = await signer();
    const ticket = (await devices.begin(who)).ticket;
    const start = await devices.start({ ticket, publicKey: device.publicKey, name });
    const token = mint(apple);
    const signed = await device.sign("enroll", start.deviceId, start.challenge, token);
    return { device, ticket, start, finish: { ticket, deviceId: start.deviceId, challenge: start.challenge, webToken: token, signature: signed } };
  }
  async function enroll(who = subject, apple = owner, name = "Test device") {
    const setup = await enrollment(who, apple, name);
    await devices.finish(setup.finish);
    return setup;
  }
  async function renewal(device: Awaited<ReturnType<typeof signer>>, deviceId: string, apple = owner) {
    const { challenge } = await devices.challenge({ deviceId, purpose: "renew" });
    const webToken = mint(apple);
    return { deviceId, challenge, webToken, signature: await device.sign("renew", deviceId, challenge, webToken) };
  }
  function current(who = subject) {
    return sql.prepare("SELECT encrypted_token, credential_source, lease_id FROM icloud_sessions WHERE product = ? AND subject = ?")
      .get(product.id, who);
  }
  return { sql, env, sessions, devices, worker, grant, rpc, post, pair, enrollment, enroll, renewal, current, requests, hold, mint,
    interrupt(token: string) { failure = token; },
    rejectApple(token: string, response: Response) { rejected = { token, response }; } };
}

test("verified private database refusal directs browser pairing and prevents further native attempts for only that owner", async t => {
  const { sql, env, sessions, pair, enrollment, enroll, renewal, devices, current, rejectApple, post, rpc, grant, requests } = await setup(t);
  await pair();
  const original = current()?.encrypted_token;
  const diagnostic = (who = subject) => sql.prepare(`SELECT native_attempt_result, native_apple_http_status,
    native_apple_error, native_apple_response FROM icloud_sessions WHERE product = ? AND subject = ?`).get(product.id, who);
  const pending = await enrollment();
  rejectApple(pending.finish.webToken, Response.json({
    serverErrorCode: "ACCESS_DENIED", reason: "private db access disabled for this account",
    ckWebAuthToken: "unretained-rotation",
    unrelated: "private-value-never-retained",
  }, { status: 403 }));
  const denied = await post<{ error: { code: string; message: string } }>("enroll/finish", pending.finish);
  assert.equal(denied.status, 403);
  assert.equal(denied.data.error.code, "browser_pairing_required");
  assert.match(denied.data.error.message, /connect_icloud/u);
  assert.deepEqual({ ...diagnostic() }, {
    native_attempt_result: "apple_request_failed", native_apple_http_status: 403,
    native_apple_error: "PRIVATE_DB_ACCESS_DISABLED", native_apple_response: "rotated",
  });
  assert.equal(current()?.encrypted_token, original);
  assert.equal(current()?.lease_id, null);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  assert.equal(count(sql, "icloud_devices"), 0);
  const before = requests.length;
  await assert.rejects(devices.begin(subject), { code: "browser_pairing_required" });
  assert.equal(requests.length, before);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  const write = await grant("calorie.read calorie.write");
  assert.equal((await rpc(write, "tools/call", "begin_icloud_device_enrollment", { confirm: true })).result.structuredContent?.error?.code,
    "browser_pairing_required");
  assert.deepEqual((await sessions.status(subject)).nativeRenewal,
    { available: false, reason: "browser_pairing_required", reconnectTool: "connect_icloud" });
  await pair();
  assert.equal((await sessions.status(subject)).connected, true);
  assert.equal((await sessions.withSession(subject, client => client.currentAccount())).owner, owner);
  await assert.rejects(devices.begin(subject), { code: "browser_pairing_required" });
  await pair(otherSubject, otherOwner);
  const { device, start } = await enroll(otherSubject, otherOwner);
  assert.equal(diagnostic(otherSubject)?.native_attempt_result, "succeeded");
  assert.equal((await sessions.status(otherSubject)).nativeRenewal, undefined);
  const fresh = await renewal(device, start.deviceId, otherOwner);
  const previous = current(otherSubject)?.encrypted_token;
  rejectApple(fresh.webToken, Response.json({
    serverErrorCode: "private-value-never-retained", reason: fresh.webToken, ckWebAuthToken: "unretained-rotation",
  }, { status: 503 }));
  await assert.rejects(devices.renew(fresh), { code: "upstream_error" });
  assert.deepEqual({ ...diagnostic(otherSubject) }, {
    native_attempt_result: "apple_request_failed", native_apple_http_status: 503,
    native_apple_error: "OTHER", native_apple_response: "rotated",
  });
  assert.equal(current(otherSubject)?.encrypted_token, previous);
  assert.equal(current(otherSubject)?.lease_id, null);
  assert.equal(JSON.stringify(diagnostic(otherSubject)).includes(fresh.webToken), false);
  assert.equal(JSON.stringify(diagnostic(otherSubject)).includes("private-value"), false);
  assert.equal(diagnostic()?.native_apple_error, "PRIVATE_DB_ACCESS_DISABLED");
  sql.prepare("INSERT INTO icloud_sessions (product, subject, apple_owner) VALUES (?, ?, ?)").run(otherProduct.id, subject, owner);
  const otherDevices = new NativeICloudDevices(otherProduct, env);
  assert.ok((await otherDevices.begin(subject)).ticket);
  await sessions.disconnect(subject);
  await pair();
  assert.ok((await devices.begin(subject)).ticket);
});

test("a private database refusal on renewal blocks even an earlier native challenge while preserving revocation", async t => {
  const { sql, sessions, pair, enrollment, enroll, renewal, devices, current, rejectApple, requests } = await setup(t);
  await pair();
  const { device, start } = await enroll();
  const pending = await enrollment();
  const earlier = await renewal(device, start.deviceId);
  const denied = await renewal(device, start.deviceId);
  const prior = current()?.encrypted_token;
  rejectApple(denied.webToken, Response.json({ serverErrorCode: "ACCESS_DENIED",
    reason: "private db access disabled for this account" }, { status: 403 }));
  await assert.rejects(devices.renew(denied), { code: "browser_pairing_required" });
  const before = requests.length;
  await assert.rejects(devices.renew(earlier), { code: "browser_pairing_required" });
  await assert.rejects(devices.challenge({ deviceId: start.deviceId, purpose: "renew" }), { code: "browser_pairing_required" });
  await assert.rejects(devices.start({ ticket: pending.ticket, publicKey: pending.device.publicKey, name: "Test device" }), { code: "browser_pairing_required" });
  await assert.rejects(devices.finish(pending.finish), { code: "browser_pairing_required" });
  assert.equal(requests.length, before);
  assert.equal(current()?.encrypted_token, prior);
  assert.equal(current()?.lease_id, null);
  assert.equal(count(sql, "icloud_devices"), 1);
  const { challenge } = await devices.challenge({ deviceId: start.deviceId, purpose: "revoke" });
  assert.deepEqual(await devices.selfRevoke({ deviceId: start.deviceId, challenge,
    signature: await device.sign("revoke", start.deviceId, challenge) }), { revoked: true });
  await pair();
  assert.equal((await sessions.status(subject)).connected, true);
  await assert.rejects(devices.begin(subject), { code: "browser_pairing_required" });
});

test("the mandatory browser requirement survives failed optional diagnostics and only an exact Apple 403 creates it", async t => {
  const { sql, sessions, pair, enrollment, devices, current, rejectApple } = await setup(t);
  await pair();
  const prior = current()?.encrypted_token;
  const scenarios = [
    { status: 403, reason: "different access denied reason" },
    { status: 503, reason: "private db access disabled for this account" },
  ];
  for (const scenario of scenarios) {
    const pending = await enrollment();
    rejectApple(pending.finish.webToken, Response.json({ serverErrorCode: "ACCESS_DENIED",
      reason: scenario.reason }, { status: scenario.status }));
    await assert.rejects(devices.finish(pending.finish), { code: "reconnect_required" });
    assert.equal((await sessions.status(subject)).nativeRenewal, undefined);
  }
  const pending = await enrollment();
  rejectApple(pending.finish.webToken, Response.json({ serverErrorCode: "ACCESS_DENIED",
    reason: "private db access disabled for this account" }, { status: 403 }));
  sql.exec(`CREATE TRIGGER fail_optional_diagnostic BEFORE UPDATE OF native_attempt_result ON icloud_sessions
    BEGIN SELECT RAISE(ABORT, 'synthetic optional diagnostic failure'); END;`);
  await assert.rejects(devices.finish(pending.finish), { code: "browser_pairing_required" });
  assert.equal(current()?.encrypted_token, prior);
  assert.equal(current()?.lease_id, null);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  assert.ok(sql.prepare("SELECT native_browser_required_at FROM icloud_sessions WHERE subject = ?").get(subject)?.native_browser_required_at);
  await assert.rejects(devices.begin(subject), { code: "browser_pairing_required" });
});

test("diagnostic persistence failure cannot strand a native attempt lease or discard its previous credential", async t => {
  const { sql, pair, enrollment, enroll, renewal, devices, current } = await setup(t);
  const failDiagnostic = () => sql.exec(`CREATE TRIGGER fail_diagnostic BEFORE UPDATE OF native_attempt_result
    ON icloud_sessions BEGIN SELECT RAISE(ABORT, 'synthetic diagnostic write failure'); END;`);
  await pair();
  const original = current()?.encrypted_token;
  const pending = await enrollment(subject, otherOwner);
  failDiagnostic();
  await assert.rejects(devices.finish(pending.finish), { code: "account_mismatch" });
  assert.equal(current()?.encrypted_token, original);
  assert.equal(current()?.lease_id, null);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  sql.exec("DROP TRIGGER fail_diagnostic");
  const { device, start } = await enroll();
  const enrolled = current()?.encrypted_token;
  failDiagnostic();
  const fresh = await renewal(device, start.deviceId, otherOwner);
  await assert.rejects(devices.renew(fresh), { code: "account_mismatch" });
  assert.equal(current()?.encrypted_token, enrolled);
  assert.equal(current()?.lease_id, null);
  await assert.rejects(devices.renew(fresh), { code: "invalid_device" });
});

test("native enrollment is separately gated, needs existing pinned OAuth subject, write grant and explicit confirmation", async t => {
  const { env, grant, rpc, pair, post, devices } = await setup(t);
  const read = await grant("calorie.read"), write = await grant("calorie.read calorie.write");
  const other = await grant("calorie.read calorie.write", otherSubject);
  env.ICLOUD_DEVICE_RENEWAL_ENABLED = "0";
  assert.ok(!(await rpc(write, "tools/list")).result.tools?.some(tool => tool.name === "begin_icloud_device_enrollment"));
  env.ICLOUD_DEVICE_RENEWAL_ENABLED = "qualification";
  await pair();
  assert.ok((await rpc(write, "tools/list")).result.tools?.some(tool => tool.name === "begin_icloud_device_enrollment"));
  assert.ok(!(await rpc(other, "tools/list")).result.tools?.some(tool => tool.name === "begin_icloud_device_enrollment"));
  assert.equal((await rpc(read, "tools/call", "begin_icloud_device_enrollment", { confirm: true })).result.structuredContent?.error?.code, "insufficient_scope");
  assert.equal((await rpc(write, "tools/call", "begin_icloud_device_enrollment", { confirm: false })).result.structuredContent?.error?.code, "invalid_input");
  env.ICLOUD_DEVICE_RENEWAL_ENABLED = "1";
  assert.equal((await rpc(other, "tools/call", "begin_icloud_device_enrollment", { confirm: true })).result.structuredContent?.error?.code, "reconnect_required");
  const result = (await rpc(write, "tools/call", "begin_icloud_device_enrollment", { confirm: true })).result.structuredContent?.item as { ticket: string; expiresAt: string };
  assert.match(result.ticket, /^[a-f0-9]{64}$/u);
  assert.ok(Date.parse(result.expiresAt) > Date.now());
  assert.deepEqual(Object.keys(result).sort(), ["expiresAt", "ticket"]);
  const rejected = await post<{ error: { code: string } }>("enroll/start", { ticket: result.ticket, name: "Test", publicKey: "x" });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.data.error.code, "invalid_input");
  env.ICLOUD_NATIVE_API_TOKEN = browserAPI;
  assert.equal(devices.canEnroll(subject), false);
});

test("enrollment proves P-256 key and exact product/Apple owner, keeps a single native credential, and preserves browser fallback", async t => {
  const { sql, env, sessions, devices, post, pair, enrollment, current, requests } = await setup(t);
  await pair();
  const pending = await enrollment();
  const retry = await devices.start({ ticket: pending.ticket, publicKey: pending.device.publicKey, name: "Test device" });
  assert.equal(retry.deviceId, pending.start.deviceId);
  assert.equal(retry.challenge, pending.start.challenge);
  assert.equal(retry.expiresAt, pending.start.expiresAt);
  const remaining = Date.parse(retry.expiresAt) - Date.parse(retry.serverNow);
  assert.ok(remaining > 0 && remaining <= 600_000);
  assert.equal(retry.apiToken, nativeAPI);
  assert.notEqual(retry.apiToken, browserAPI);
  assert.equal(count(sql, "icloud_devices"), 0);
  await assert.rejects(devices.start({ ticket: pending.ticket, publicKey: (await signer()).publicKey, name: "Test device" }), { code: "invalid_enrollment" });
  const cross = await post<{ error: { code: string } }>("enroll/start",
    { ticket: pending.ticket, publicKey: pending.device.publicKey, name: "Test device" }, createPrivateICloudWorker(otherProduct, {}), otherProduct);
  assert.equal(cross.status, 403);
  const fake = await signer();
  const bad = { ...pending.finish, signature: await fake.sign("enroll", pending.start.deviceId, pending.start.challenge, pending.finish.webToken) };
  const before = requests.length;
  await assert.rejects(devices.finish(bad), { code: "invalid_device" });
  assert.equal(requests.length, before);
  const result = await post<{ deviceId: string; renewedAt: string }>("enroll/finish", pending.finish);
  assert.equal(result.status, 200);
  assert.equal(result.data.deviceId, pending.start.deviceId);
  assert.deepEqual(Object.keys(result.data).sort(), ["deviceId", "renewedAt"]);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  assert.equal(count(sql, "icloud_devices"), 1);
  assert.equal(current()?.credential_source, "device");
  assert.ok(!String(current()?.encrypted_token).includes("fixture-token"));
  assert.equal((await sessions.withSession(subject, client => client.currentAccount())).owner, owner);
  assert.equal(requests.at(-1)?.api, nativeAPI);
  assert.deepEqual((await devices.list(otherSubject)).items, []);
  assert.deepEqual(await devices.revoke(otherSubject, pending.start.deviceId), { revoked: false });
  await assert.rejects(devices.finish(pending.finish), { code: "invalid_enrollment" });
  await pair();
  assert.equal(current()?.credential_source, "browser");
  assert.equal((await sessions.withSession(subject, client => client.currentAccount())).owner, owner);
  assert.equal(requests.at(-1)?.api, browserAPI);
  assert.equal(count(sql, "icloud_devices"), 1);
  env.ICLOUD_DEVICE_RENEWAL_ENABLED = "0";
  await assert.rejects(devices.challenge({ deviceId: pending.start.deviceId, purpose: "renew" }), { code: "unavailable" });
});

test("wrong Apple owner and ambiguous Apple response consume attempt without replacing a working browser credential", async t => {
  const { sql, sessions, devices, pair, enrollment, current, requests, interrupt } = await setup(t);
  await pair();
  const original = current()?.encrypted_token;
  const wrong = await enrollment(subject, otherOwner);
  await assert.rejects(devices.finish(wrong.finish), { code: "account_mismatch" });
  assert.equal(sql.prepare("SELECT native_attempt_result FROM icloud_sessions WHERE subject = ?").get(subject)?.native_attempt_result,
    "apple_account_mismatch");
  assert.equal(current()?.encrypted_token, original);
  assert.equal(current()?.lease_id, null);
  assert.equal(count(sql, "icloud_devices"), 0);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  const failed = await enrollment();
  interrupt(failed.finish.webToken);
  await assert.rejects(devices.finish(failed.finish), { code: "upstream_error" });
  assert.equal(sql.prepare("SELECT native_apple_response FROM icloud_sessions WHERE subject = ?").get(subject)?.native_apple_response,
    "transport_failed");
  assert.equal(current()?.encrypted_token, original);
  assert.equal(current()?.credential_source, "browser");
  assert.equal(count(sql, "icloud_devices"), 0);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  const before = requests.length;
  await assert.rejects(devices.finish(failed.finish), { code: "invalid_enrollment" });
  assert.equal(requests.length, before);
  assert.equal((await sessions.withSession(subject, client => client.currentAccount())).owner, owner);
});

test("a lost enrollment response can recover without clearing an identity while the server holds its lease", async t => {
  const { devices, pair, enrollment, hold, renewal } = await setup(t);
  await pair();
  const pending = await enrollment();
  await assert.rejects(devices.challenge({ deviceId: pending.start.deviceId, purpose: "renew" }), { code: "busy" });
  const paused = hold(pending.finish.webToken);
  const running = devices.finish(pending.finish);
  await paused.entered;
  await assert.rejects(devices.challenge({ deviceId: pending.start.deviceId, purpose: "renew" }), { code: "busy" });
  paused.resume();
  await running;
  await devices.renew(await renewal(pending.device, pending.start.deviceId));
});

test("renewal consumes challenges once, authenticates signed token hash, and rejects expired, wrong-product or wrong-purpose proof", async t => {
  const { sql, env, devices, sessions, pair, enroll, renewal, current, requests } = await setup(t);
  await pair();
  const { start, device } = await enroll();
  const renewalInput = await renewal(device, start.deviceId);
  const before = requests.length;
  await assert.rejects(devices.renew({ ...renewalInput, webToken: renewalInput.webToken + "tampered" }), { code: "invalid_device" });
  const wrongPurpose = await devices.challenge({ deviceId: start.deviceId, purpose: "revoke" });
  await assert.rejects(devices.renew({ ...renewalInput, challenge: wrongPurpose.challenge,
    signature: await device.sign("renew", start.deviceId, wrongPurpose.challenge, renewalInput.webToken) }), { code: "invalid_device" });
  // Even a matching device ID/key in a different product's independent row
  // cannot validate the first product's HMAC challenge or signature.
  sql.prepare("INSERT INTO icloud_sessions (product, subject, apple_owner, encrypted_token) VALUES (?, ?, ?, NULL)")
    .run(otherProduct.id, subject, owner);
  sql.prepare(`INSERT INTO icloud_devices (product, device_id, subject, apple_owner, public_key, name, created_at, last_renewed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(otherProduct.id, start.deviceId, subject, owner, device.publicKey, "Other", Date.now(), Date.now());
  const other = new NativeICloudDevices(otherProduct, env);
  await assert.rejects(other.renew(renewalInput), { code: "invalid_device" });
  const later = Date.now() + 301_000;
  const clock = t.mock.method(Date, "now", () => later);
  await assert.rejects(devices.renew(renewalInput), { code: "invalid_device" });
  clock.mock.restore();
  assert.equal(requests.length, before);
  assert.equal(count(sql, "icloud_device_replays"), 0);
  const result = await devices.renew(renewalInput);
  assert.ok(Date.parse(result.renewedAt) > 0);
  assert.equal(count(sql, "icloud_device_replays"), 1);
  await assert.rejects(devices.renew(renewalInput), { code: "invalid_device" });
  assert.equal(requests.length, before + 1);
  assert.equal(current()?.credential_source, "device");
  assert.equal((await sessions.withSession(subject, client => client.currentAccount())).owner, owner);
});

test("busy enroll and renewal preserve challenges, and disconnected active lease cannot falsely report disconnect", async t => {
  const { sql, sessions, devices, pair, enrollment, renewal, requests } = await setup(t);
  await pair();
  const pending = await enrollment();
  sql.prepare("UPDATE icloud_sessions SET encrypted_token = NULL, lease_id = 'busy', lease_until = ? WHERE subject = ?")
    .run(Date.now() + 60_000, subject);
  const before = requests.length;
  await assert.rejects(devices.finish(pending.finish), { code: "busy" });
  assert.equal((await sessions.status(subject)).busy, true);
  await assert.rejects(sessions.withSession(subject, client => client.currentAccount()), { code: "busy" });
  await assert.rejects(sessions.disconnect(subject), { code: "busy" });
  assert.equal(count(sql, "icloud_device_enrollments"), 1);
  assert.equal(requests.length, before);
  sql.prepare("UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE subject = ?").run(subject);
  await devices.finish(pending.finish);
  const fresh = await renewal(pending.device, pending.start.deviceId);
  sql.prepare("UPDATE icloud_sessions SET lease_id = 'busy', lease_until = ? WHERE subject = ?").run(Date.now() + 60_000, subject);
  await assert.rejects(devices.renew(fresh), { code: "busy" });
  assert.equal(count(sql, "icloud_device_replays"), 0);
  sql.prepare("UPDATE icloud_sessions SET lease_id = 'expired', lease_until = ? WHERE subject = ?").run(Date.now() - 1, subject);
  await devices.renew(fresh);
  assert.equal((await sessions.status(subject)).connected, true);
});

test("one device cannot overwrite another's in-flight renewal, revoked device cannot finalize, and full disconnect cascades authorization", async t => {
  const { sql, devices, sessions, pair, enroll, renewal, current, hold, requests } = await setup(t);
  await pair();
  const first = await enroll(subject, owner, "First");
  const second = await enroll(subject, owner, "Second");
  const a = await renewal(first.device, first.start.deviceId);
  const b = await renewal(second.device, second.start.deviceId);
  const original = current()?.encrypted_token;
  const pause = hold(a.webToken);
  const ongoing = devices.renew(a);
  await pause.entered;
  const before = requests.length;
  await assert.rejects(devices.renew(b), { code: "busy" });
  assert.equal(requests.length, before);
  assert.deepEqual(await devices.revoke(subject, first.start.deviceId), { revoked: true });
  pause.resume();
  await assert.rejects(ongoing, { code: "invalid_device" });
  assert.equal(current()?.encrypted_token, original);
  await devices.renew(b);
  const signedRevoke = await devices.challenge({ deviceId: second.start.deviceId, purpose: "revoke" });
  const revoke = { deviceId: second.start.deviceId, challenge: signedRevoke.challenge,
    signature: await second.device.sign("revoke", second.start.deviceId, signedRevoke.challenge) };
  assert.deepEqual(await devices.selfRevoke(revoke), { revoked: true });
  await assert.rejects(devices.selfRevoke(revoke), { code: "invalid_device" });
  const third = await enroll();
  await devices.renew(await renewal(third.device, third.start.deviceId));
  await devices.begin(subject);
  assert.ok(count(sql, "icloud_device_replays") > 0);
  await sessions.disconnect(subject);
  assert.equal(count(sql, "icloud_devices"), 0);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  assert.equal(count(sql, "icloud_device_replays"), 0);
  await pair();
  await assert.rejects(devices.challenge({ deviceId: third.start.deviceId, purpose: "renew" }), { code: "invalid_device" });
});

test("renewal failure preserves previous token, consumes replay, and interrupted D1 finalization cannot partially publish", async t => {
  const { env, sessions, devices, pair, enroll, renewal, current, requests, hold } = await setup(t);
  await pair();
  const { start, device } = await enroll();
  const original = current()?.encrypted_token;
  const wrong = await renewal(device, start.deviceId, otherOwner);
  await assert.rejects(devices.renew(wrong), { code: "account_mismatch" });
  assert.equal(current()?.encrypted_token, original);
  const before = requests.length;
  await assert.rejects(devices.renew(wrong), { code: "invalid_device" });
  assert.equal(requests.length, before);
  const next = await renewal(device, start.deviceId);
  const pending = hold(next.webToken);
  const running = devices.renew(next);
  await pending.entered;
  const originalBatch = env.ICLOUD_DB.batch.bind(env.ICLOUD_DB);
  let fail = true;
  t.mock.method(env.ICLOUD_DB, "batch", async (statements: D1PreparedStatement[]) => {
    if (fail) {
      fail = false;
      throw new Error("Synthetic D1 finalization interruption");
    }
    return originalBatch(statements);
  });
  pending.resume();
  await assert.rejects(running, /Synthetic D1 finalization interruption/u);
  assert.equal(current()?.encrypted_token, original);
  assert.equal(current()?.lease_id, null);
  await assert.rejects(devices.renew(next), { code: "invalid_device" });
  await devices.renew(await renewal(device, start.deviceId));
  assert.equal((await sessions.status(subject)).connected, true);
});

test("failed native renewal after reclaiming an expired lease cannot resurrect an ambiguous prior credential", async t => {
  const { sql, devices, sessions, pair, enrollment, enroll, renewal, current } = await setup(t);
  await pair();
  sql.prepare("UPDATE icloud_sessions SET lease_id = 'interrupted-browser', lease_until = ? WHERE subject = ?").run(Date.now() - 1, subject);
  const wrongEnrollment = await enrollment(subject, otherOwner);
  await assert.rejects(devices.finish(wrongEnrollment.finish), { code: "account_mismatch" });
  assert.equal(current()?.encrypted_token, null);
  assert.equal((await sessions.status(subject)).disconnectReason, "request_interrupted");
  await assert.rejects(sessions.withSession(subject, client => client.currentAccount()), { code: "reconnect_required" });
  const { start, device } = await enroll();
  sql.prepare("UPDATE icloud_sessions SET lease_id = 'interrupted-device', lease_until = ? WHERE subject = ?").run(Date.now() - 1, subject);
  await assert.rejects(devices.renew(await renewal(device, start.deviceId, otherOwner)), { code: "account_mismatch" });
  assert.equal(current()?.encrypted_token, null);
  assert.equal((await sessions.status(subject)).disconnectReason, "request_interrupted");
  assert.equal(current()?.lease_id, null);
  await assert.rejects(sessions.withSession(subject, client => client.currentAccount()), { code: "reconnect_required" });
  await devices.renew(await renewal(device, start.deviceId));
  assert.equal((await sessions.status(subject)).connected, true);
});

test("verified independent browser disconnect cascades devices and enrollment while preserving other subjects", async t => {
  const { sql, sessions, devices, pair, enroll } = await setup(t);
  await pair();
  await pair(otherSubject, otherOwner);
  const first = await enroll();
  const other = await enroll(otherSubject, otherOwner, "Other device");
  await devices.begin(subject);
  const opened = await sessions.beginBrowserRevocation();
  await sessions.verifyBrowserRevocationState(opened.browser, opened.state);
  const confirmation = await sessions.verifyBrowserRevocation(opened.browser, opened.state, subject);
  sql.prepare("UPDATE icloud_sessions SET encrypted_token = NULL, lease_id = 'busy', lease_until = ? WHERE subject = ?")
    .run(Date.now() + 60_000, subject);
  await assert.rejects(sessions.finishBrowserRevocation(opened.browser, confirmation), { code: "busy" });
  assert.equal(count(sql, "icloud_devices"), 2);
  assert.equal(count(sql, "icloud_device_enrollments"), 1);
  sql.prepare("UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE subject = ?").run(subject);
  await sessions.finishBrowserRevocation(opened.browser, confirmation);
  assert.equal(count(sql, "icloud_devices"), 1);
  assert.equal(count(sql, "icloud_device_enrollments"), 0);
  await assert.rejects(devices.challenge({ deviceId: first.start.deviceId, purpose: "renew" }), { code: "invalid_device" });
  assert.ok(await devices.challenge({ deviceId: other.start.deviceId, purpose: "renew" }));
  assert.equal((await sessions.status(otherSubject)).connected, true);
});

test("worker challenge, renew, revoke and MCP device management enforce native activation and proof", async t => {
  const { env, sql, worker, devices, pair, enroll, grant, rpc, post, mint, requests } = await setup(t);
  const { ICLOUD_NATIVE_API_TOKEN: _token, ICLOUD_DEVICE_RENEWAL_ENABLED: _mode, ...dormant } = env;
  const disabled = await worker.fetch(new Request(product.origin + "/icloud/device/challenge", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ deviceId: "0".repeat(64), purpose: "renew" }),
  }), dormant);
  assert.equal(disabled.status, 404);
  await pair();
  const first = await enroll();
  const second = await enroll(subject, owner, "Second");
  const read = await grant("calorie.read"), write = await grant("calorie.read calorie.write");
  const listed = (await rpc(read, "tools/call", "list_icloud_devices", {})).result.structuredContent?.item as { items: Array<{ deviceId: string }> };
  assert.deepEqual(new Set(listed.items.map(item => item.deviceId)), new Set([first.start.deviceId, second.start.deviceId]));
  const denied = await rpc(read, "tools/call", "revoke_icloud_device", { deviceId: first.start.deviceId, confirm: true });
  assert.equal(denied.result.structuredContent?.error?.code, "insufficient_scope");
  assert.deepEqual((await rpc(write, "tools/call", "revoke_icloud_device", { deviceId: first.start.deviceId, confirm: true })).result.structuredContent?.item, { revoked: true });
  const revoked = await post<{ error: { code: string } }>("challenge", { deviceId: first.start.deviceId, purpose: "renew" });
  assert.equal(revoked.status, 403);
  assert.equal(revoked.data.error.code, "invalid_device");
  const opened = await post<{ challenge: string; expiresAt: string; serverNow: string }>("challenge", { deviceId: second.start.deviceId, purpose: "renew" });
  assert.equal(opened.status, 200);
  assert.equal(Date.parse(opened.data.expiresAt) - Date.parse(opened.data.serverNow), 300_000);
  const token = mint(owner);
  const input = { deviceId: second.start.deviceId, challenge: opened.data.challenge, webToken: token,
    signature: await second.device.sign("renew", second.start.deviceId, opened.data.challenge, token) };
  const before = requests.length;
  sql.prepare("UPDATE icloud_sessions SET lease_id = 'busy', lease_until = ? WHERE subject = ?").run(Date.now() + 60_000, subject);
  const busyResult = await post<{ error: { code: string } }>("renew", input);
  assert.equal(busyResult.status, 409);
  assert.equal(busyResult.data.error.code, "busy");
  assert.equal(requests.length, before);
  sql.prepare("UPDATE icloud_sessions SET lease_id = NULL, lease_until = 0 WHERE subject = ?").run(subject);
  const renewed = await post<{ renewedAt: string }>("renew", input);
  assert.equal(renewed.status, 200);
  assert.equal(renewed.headers.get("Cache-Control"), "no-store");
  assert.deepEqual(Object.keys(renewed.data), ["renewedAt"]);
  assert.equal((await post("renew", input)).status, 403);
  const revokeChallenge = (await post<{ challenge: string }>("challenge", { deviceId: second.start.deviceId, purpose: "revoke" })).data.challenge;
  const signed = { deviceId: second.start.deviceId, challenge: revokeChallenge,
    signature: await second.device.sign("revoke", second.start.deviceId, revokeChallenge) };
  assert.deepEqual((await post("revoke", signed)).data, { revoked: true });
  assert.equal((await post("revoke", signed)).status, 403);
  assert.equal((await devices.list(subject)).items.length, 0);
});

test("missing native API identifier prompts browser reconnect and never sends a device credential using the browser identifier", async t => {
  const { env, sessions, pair, enroll, current, requests } = await setup(t);
  await pair();
  await enroll();
  const encrypted = current()?.encrypted_token;
  const before = requests.length;
  env.ICLOUD_NATIVE_API_TOKEN = "";
  const status = await sessions.status(subject);
  assert.equal(status.connected, false);
  assert.equal(status.disconnectReason, "native_api_identifier_unavailable");
  await assert.rejects(sessions.withSession(subject, client => client.currentAccount()),
    { code: "reconnect_required", message: /connect_icloud/u });
  assert.equal(requests.length, before);
  assert.equal(current()?.encrypted_token, encrypted);
  await pair();
  assert.equal((await sessions.withSession(subject, client => client.currentAccount())).owner, owner);
  assert.equal(requests.at(-1)?.api, browserAPI);
});

test("a claimed enrollment cannot be superseded or purged by another enrollment during its live lease", async t => {
  const { sql, devices, pair, enrollment, hold } = await setup(t);
  await pair();
  await pair(otherSubject, otherOwner);
  const pending = await enrollment();
  const paused = hold(pending.finish.webToken);
  const running = devices.finish(pending.finish);
  await paused.entered;
  await assert.rejects(devices.begin(subject), { code: "busy" });
  sql.prepare("UPDATE icloud_device_enrollments SET expires_at = ? WHERE subject = ?").run(Date.now() - 1, subject);
  await devices.begin(otherSubject);
  assert.equal(count(sql, "icloud_device_enrollments"), 2);
  await assert.rejects(devices.challenge({ deviceId: pending.start.deviceId, purpose: "renew" }), { code: "busy" });
  paused.resume();
  assert.equal((await running).deviceId, pending.start.deviceId);
  assert.equal(count(sql, "icloud_devices"), 1);
  assert.equal(count(sql, "icloud_device_enrollments"), 1);
});

test("ticketed browser disconnect that encounters a native lease asks for a fresh verified link", async t => {
  const { sql, sessions, pair } = await setup(t);
  await pair();
  const link = await sessions.begin(subject, "disconnect");
  const opened = await sessions.open(new URL(link.url).searchParams.get("ticket")!, "disconnect");
  await sessions.claimOAuthCallback(opened.browser, opened.state);
  await sessions.verifyBrowser(opened.browser, subject, "disconnect");
  sql.prepare("UPDATE icloud_sessions SET lease_id = 'busy', lease_until = ? WHERE subject = ?").run(Date.now() + 60_000, subject);
  await assert.rejects(sessions.finishDisconnect(opened.browser), { code: "busy", message: /request a new disconnect link/u });
  assert.equal((await sessions.status(subject)).connected, true);
});

test("gateway renewal scopes are independently activated on the companion route", () => {
  const anchor = HOSTED_ROUTES["/anchor/mcp"]!;
  const calorie = HOSTED_ROUTES["/calorie/mcp"]!;
  assert.equal(routeForActivation(anchor, ["anchor-icloud-read", "anchor", "anchor-icloud"]).toolScopes?.list_icloud_devices, undefined);
  const anchorRead = routeForActivation(anchor, ["anchor-icloud-read", "anchor-icloud-renewal"]);
  assert.deepEqual(anchorRead.toolScopes?.list_icloud_devices, ["anchor.read"]);
  assert.equal(anchorRead.toolScopes?.begin_icloud_device_enrollment, undefined);
  const anchorFull = routeForActivation(anchor, ["anchor", "anchor-icloud-read", "anchor-icloud", "anchor-icloud-renewal"]);
  assert.deepEqual(anchorFull.toolScopes?.begin_icloud_device_enrollment, ["anchor.read", "anchor.icloud.write"]);
  assert.equal(routeForActivation(calorie, ["calorie", "calorie-icloud-read", "calorie-icloud-renewal"]).toolScopes?.list_icloud_devices, undefined);
  const calorieRead = routeForActivation(calorie, ["calorie-icloud-read", "calorie-icloud-shared", "calorie-icloud-renewal"]);
  assert.deepEqual(calorieRead.toolScopes?.list_icloud_devices, ["calorie.read"]);
  assert.equal(calorieRead.toolScopes?.begin_icloud_device_enrollment, undefined);
  const calorieFull = routeForActivation(calorie, ["calorie", "calorie-icloud-read", "calorie-icloud-shared", "calorie-icloud-renewal"]);
  assert.deepEqual(calorieFull.toolScopes?.begin_icloud_device_enrollment, ["calorie.read", "calorie.write"]);
});
