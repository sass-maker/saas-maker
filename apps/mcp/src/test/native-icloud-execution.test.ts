import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { NativeICloudExecution } from "../private-icloud/execution.js";
import { calorieExecutionTools } from "../private-icloud/calorie-records.js";
import { anchorExecutionTools } from "../private-icloud/anchor-commands.js";
import { anchorProduct, anchorTools } from "../private-icloud/anchor.js";
import calorieWorker, { calorieProduct, calorieTools } from "../private-icloud/calorie.js";
import { AnchorHostedJournal, type AnchorHostedJournalService } from "../private-icloud/anchor-hosted.js";
import { parseAnchorHostedTool } from "../private-icloud/anchor-hosted-policy.js";
import { CalorieHostedJournal, type CalorieHostedJournalService, type HostedAuthority, type HostedPrincipal } from "../private-icloud/calorie-hosted.js";
import { createPrivateICloudWorker } from "../private-icloud/worker.js";
import { CloudKitError, type CloudKitProduct } from "../private-icloud/cloudkit.js";
import { digest, encrypt } from "../private-icloud/session.js";
import { HOSTED_ROUTES, routeForActivation } from "../hosted.js";
import { handleHostedRequest } from "../worker.js";

const product = { ...calorieProduct, origin: "https://fixture-execution.example" };
const subject = "google-oauth2|fixture-owner", otherSubject = "google-oauth2|fixture-other";
const owner = "apple-fixture-owner", otherOwner = "apple-fixture-other";
const uuid = "11111111-1111-4111-8111-111111111111";
const getArgs = { kind: "food", id: uuid };
const deleteArgs = { ...getArgs, expectedVersion: "v1", confirm: true };
const tombstone = { ...getArgs, version: "v2", modifiedAt: 1760000000000, data: null };
const tools = calorieExecutionTools;
const capabilities = Object.keys(tools);
const err = (code: string) => (error: unknown) => error instanceof CloudKitError && error.code === code;

function database() {
  const sql = new DatabaseSync(":memory:");
  sql.exec("PRAGMA foreign_keys=ON");
  const migrations = new URL("../../private-icloud/migrations/", import.meta.url);
  for (const file of readdirSync(migrations).filter(name => name.endsWith(".sql")).sort()) sql.exec(readFileSync(new URL(file, migrations), "utf8"));
  const db = {
    prepare(query: string) {
      const statement = sql.prepare(query);
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async first() { return statement.get(...args) ?? null; },
            async all() { return { results: statement.all(...args) }; },
            async run() {
              // Cloudflare D1 meta.changes includes trigger and FK effects.
              const before=Number(sql.prepare("SELECT total_changes() AS n").get()!.n);
              statement.run(...args);
              return {meta:{changes:Number(sql.prepare("SELECT total_changes() AS n").get()!.n)-before}};
            },
          };
        },
      };
    },
    async batch(statements: Array<{ run(): Promise<{ meta: { changes: number } }> }>) {
      sql.exec("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sql.exec("COMMIT");
        return results;
      } catch (error) { sql.exec("ROLLBACK"); throw error; }
    },
  } as unknown as D1Database;
  return { sql, db };
}

async function signer() {
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  return {
    publicKey: Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("base64url"),
    async sign(purpose: string, deviceId: string, challenge: string, payload: string, domain = "fleet-icloud-execution-v1", selected = product.id) {
      const message = new TextEncoder().encode(`${domain}\n${selected}\n${purpose}\n${deviceId}\n${challenge}\n${await digest(payload)}`);
      return Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, message)).toString("base64url");
    },
  };
}

let fixture = 0;
async function setup(t: TestContext) {
  const { sql, db } = database();
  t.after(() => sql.close());
  const oauthKey = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(oauthKey.publicKey), kid: "fixture", alg: "RS256" };
  const baseEnv = {
    ICLOUD_DB: db, CLOUDKIT_API_TOKEN: "synthetic-browser-api", ICLOUD_NATIVE_API_TOKEN: "synthetic-native-api",
    ICLOUD_SESSION_SECRET: "synthetic-test-session-secret-32-character-minimum",
    AUTH0_ISSUER: `https://execution-fixture-${++fixture}.auth0.com/`, AUTH0_BROWSER_CLIENT_ID: "fixture-client",
    ICLOUD_WRITES_ENABLED: "qualification", ICLOUD_QUALIFICATION_SUBJECT: subject, ICLOUD_QUALIFICATION_GROUPS: "",
    ICLOUD_DEVICE_EXECUTION_ENABLED: "qualification", ICLOUD_EXECUTION_JOBS_ENABLED: "qualification",
  };
  const env: typeof baseEnv & { ICLOUD_EXECUTION_IDENTITY_ENDPOINT?: string } = baseEnv;
  const remoteRequests: string[] = [];
  let rejectDirect = false, failPublic = false;
  let publicShape: "top" | "lookup" | "both" | "conflict" | "missing" | "http-text" | "redirect" | "identity-error" | "mixed" | "malformed-lookup" = "top";
  let disableExecutionDuringProof = false;
  let identityProofHook: (() => void) | undefined;
  t.mock.method(globalThis, "fetch", async (input: URL | Request | string) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.href === `${env.AUTH0_ISSUER}.well-known/jwks.json`) return Response.json({ keys: [jwk] });
    assert.equal(url.hostname, "api.apple-cloudkit.com");
    remoteRequests.push(url.pathname);
    if (url.pathname.endsWith("/public/users/caller") || url.pathname.endsWith("/public/users/current")) {
      assert.equal(url.pathname, `/database/1/${product.container}/production/public/users/${env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT ?? "caller"}`);
      assert.equal(url.searchParams.get("ckAPIToken"), env.ICLOUD_NATIVE_API_TOKEN);
      if (failPublic) return Response.json({ serverErrorCode: "ACCESS_DENIED" }, { status: 403 });
      if (publicShape === "http-text") return new Response("fixture failure", { status: 503 });
      if (publicShape === "redirect") return new Response(null, { status: 302, headers: { Location: "https://apple.example/fixture" } });
      if (disableExecutionDuringProof) env.ICLOUD_DEVICE_EXECUTION_ENABLED = "0";
      identityProofHook?.(); identityProofHook = undefined;
      const token = url.searchParams.get("ckWebAuthToken");
      const name = token === "other-web-token" ? otherOwner : owner;
      const identity = publicShape === "top" ? { userRecordName: name } : publicShape === "lookup" ? { lookupInfo: { userRecordName: name } } :
        publicShape === "both" ? { userRecordName: name, lookupInfo: { userRecordName: name } } :
        publicShape === "conflict" ? { userRecordName: name, lookupInfo: { userRecordName: name === owner ? otherOwner : owner } } :
        publicShape === "identity-error" ? { serverErrorCode: "ACCESS_DENIED", userRecordName: name } :
        publicShape === "mixed" ? { userRecordName: name, users: [{ userRecordName: name }] } :
        publicShape === "malformed-lookup" ? { userRecordName: name, lookupInfo: { userRecordName: 0 } } : { lookupInfo: { emailAddress: "fixture@example.com" } };
      const response = env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT === "current" ? identity : { users: [identity] };
      return Response.json(response, { headers: { "X-Apple-CloudKit-Web-Auth-Token": "discard-this-rotated-token" } });
    }
    assert.equal(url.searchParams.get("ckAPIToken"), env.CLOUDKIT_API_TOKEN);
    if (rejectDirect) return Response.json({ serverErrorCode: "AUTHENTICATION_REQUIRED" }, { status: 421 });
    // For an actual direct get call return a native tombstone.
    assert.match(url.pathname, /\/private\/records\/lookup$/u);
    return Response.json({ records: [{ recordName: `food-${uuid}`, recordType: "MirrorRecord", recordChangeTag: "v2", fields: { modifiedAt: { value: 1760000000000 }, payload: { value: null } } }] }, { headers: { "X-Apple-CloudKit-Web-Auth-Token": "direct-rotated-token" } });
  });
  sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(product.id, subject, owner);
  sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(product.id, otherSubject, otherOwner);
  const execution = new NativeICloudExecution(product, env, tools);
  const worker = createPrivateICloudWorker(product, calorieTools, { execution: { specs: tools, automatic: true } });
  async function grant(scope: string, who = subject, selected: CloudKitProduct = product) {
    return new SignJWT({ scope }).setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer(env.AUTH0_ISSUER)
      .setAudience(selected.audience).setSubject(who).setIssuedAt().setExpirationTime("5m").sign(oauthKey.privateKey);
  }
  async function rpc(bearer: string, method: string, name?: string, args?: object, selectedWorker = worker, selected: CloudKitProduct = product) {
    const response = await selectedWorker.fetch(new Request(selected.origin + "/mcp", { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { name, arguments: args } }) }), env);
    return response.json() as Promise<{ result?: { tools?: { name: string; inputSchema: Record<string, unknown> }[]; isError?: boolean; structuredContent?: { item?: Record<string, unknown>; error?: { code: string } } }; error?: object }>;
  }
  async function post(path: string, body: object) {
    const response = await worker.fetch(new Request(product.origin + "/icloud/execution/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), env);
    return { status: response.status, data: await response.json() as Record<string, unknown> };
  }
  async function enrollment(webToken = "owner-web-token") {
    const key = await signer(), { ticket } = await execution.begin(subject);
    const start = await execution.start({ ticket, publicKey: key.publicKey, name: "Fixture device" });
    const finish = { ticket, deviceId: start.deviceId, challenge: start.challenge, webToken,
      signature: await key.sign("enroll", start.deviceId, start.challenge, webToken) };
    return { key, start, finish };
  }
  async function enroll() {
    const pending = await enrollment();
    await execution.finish(pending.finish);
    return pending;
  }
  async function signed(device: Awaited<ReturnType<typeof enrollment>>, purpose: "poll" | "complete" | "revoke", payload: object) {
    const { deviceId } = device.start, { challenge } = await execution.challenge({ deviceId, purpose });
    const body = JSON.stringify(payload);
    return { deviceId, challenge, payload: body, signature: await device.key.sign(purpose, deviceId, challenge, body) };
  }
  async function heartbeat(device: Awaited<ReturnType<typeof enrollment>>) { return execution.poll(await signed(device, "poll", { capabilities })); }
  async function browserConnected(connected = true) {
    const encrypted = connected ? await encrypt(env.ICLOUD_SESSION_SECRET, product, subject, "direct-browser-token", "browser") : null;
    sql.prepare("UPDATE icloud_sessions SET encrypted_token=? WHERE product=? AND subject=?").run(encrypted, product.id, subject);
  }
  function count(table: string) {
    assert.match(table, /^icloud_execution_[a-z]+$/u);
    return Number(sql.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count);
  }
  function queue(name: keyof typeof tools, args: object, requireDisconnected = false) {
    const tool = tools[name], parsed = tool.parse(args);
    return execution.enqueue(subject, name, parsed, tool.operationKey(parsed), requireDisconnected);
  }
  function sessionCredential() {
    const row = sql.prepare("SELECT * FROM icloud_sessions WHERE product=? AND subject=?").get(product.id, subject)!;
    return Object.fromEntries(Object.entries(row).filter(([name]) => !name.startsWith("execution_")));
  }
  return { env, sql, execution, remoteRequests, grant, rpc, post, enroll, enrollment, signed, heartbeat, browserConnected, count, queue, sessionCredential,
    rejectDirect() { rejectDirect = true; }, failPublic() { failPublic = true; }, publicShape(shape: typeof publicShape) { publicShape = shape; }, disableDuringProof() { disableExecutionDuringProof = true; }, beforeIdentityResponse(hook: () => void) { identityProofHook = hook; } };
}

test("execution enrollment proves only exact pinned caller via public identity without replacing browser credential", async t => {
  const f = await setup(t);
  await f.browserConnected();
  const before = f.sessionCredential();
  await assert.rejects(f.execution.begin(otherSubject), err("unavailable"));
  const other = await f.enrollment("other-web-token");
  await assert.rejects(f.execution.finish(other.finish), err("account_mismatch"));
  assert.equal(f.count("icloud_execution_devices"), 0);
  const mismatch = (await f.execution.status(subject)).lastEnrollmentAttempt!;
  assert.equal(mismatch.result, "apple_account_mismatch");
  assert.equal(mismatch.appleResponse, "top_level_record_name");
  assert.equal((await f.execution.status(subject)).available, true);
  assert.equal((await f.execution.status(subject)).identityEndpoint, "caller");
  const pending = await f.enrollment();
  assert.equal((await f.execution.start({ ticket: pending.finish.ticket, publicKey: pending.key.publicKey, name: "Fixture device" })).deviceId, pending.start.deviceId);
  const wrongKey = await signer();
  await assert.rejects(f.execution.start({ ticket: pending.finish.ticket, publicKey: wrongKey.publicKey, name: "Fixture device" }), err("invalid_enrollment"));
  await assert.rejects(f.execution.finish({ ...pending.finish, signature: await pending.key.sign("enroll", pending.start.deviceId, pending.start.challenge, pending.finish.webToken, "fleet-icloud-device-v1") }), err("invalid_device"));
  await assert.rejects(f.execution.finish({ ...pending.finish, signature: await pending.key.sign("enroll", pending.start.deviceId, pending.start.challenge, pending.finish.webToken, "fleet-icloud-execution-v1", "anchor") }), err("invalid_device"));
  await f.execution.finish(pending.finish);
  await assert.rejects(f.execution.finish(pending.finish), err("invalid_enrollment"));
  await assert.rejects(f.execution.begin(subject), err("device_limit"));
  assert.equal(f.count("icloud_execution_devices"), 1);
  assert.deepEqual(f.sessionCredential(), before);
  assert.deepEqual(f.remoteRequests, Array(2).fill(`/database/1/${product.container}/production/public/users/caller`));
  assert.equal(f.count("icloud_execution_enrollments"), 0);
  assert.equal((await f.execution.status(subject)).device?.online, false);
  const last = (await f.execution.status(subject)).lastEnrollmentAttempt!;
  assert.equal(last.result, "succeeded");
  assert.equal(last.appleHttpStatus, 200);
  assert.equal(last.appleResponse, "top_level_record_name");
  assert.deepEqual(await f.execution.list(otherSubject), { items: [] });
  const otherProduct = new NativeICloudExecution({ ...product, id: "anchor" }, f.env, tools);
  await assert.rejects(otherProduct.challenge({ deviceId: pending.start.deviceId, purpose: "poll" }), err("invalid_device"));
});

test("execution enrollment fails closed if Apple cannot verify public caller; no session touch", async t => {
  const f = await setup(t);
  await f.browserConnected();
  const before = f.sessionCredential();
  const pending = await f.enrollment();
  f.failPublic();
  await assert.rejects(f.execution.finish(pending.finish), err("upstream_error"));
  assert.equal(f.count("icloud_execution_devices"), 0);
  assert.equal(f.count("icloud_execution_enrollments"), 0);
  assert.deepEqual(f.sessionCredential(), before);
  const attempt = (await f.execution.status(subject)).lastEnrollmentAttempt!;
  assert.equal(attempt.result, "apple_request_failed");
  assert.equal(attempt.appleHttpStatus, 403);
  assert.equal(attempt.appleError, "ACCESS_DENIED");
  assert.equal(attempt.appleResponse, "http_response");
});

test("public caller lookupInfo record name proves exact pin; conflicting or missing identity fails closed with bounded diagnostics", async t => {
  const f = await setup(t);
  await f.browserConnected();
  const before = f.sessionCredential();
  f.publicShape("lookup");
  const wrong = await f.enrollment("other-web-token");
  await assert.rejects(f.execution.finish(wrong.finish), err("account_mismatch"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, "lookup_record_name");
  f.publicShape("conflict");
  const conflicting = await f.enrollment();
  await assert.rejects(f.execution.finish(conflicting.finish), err("upstream_error"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, "conflicting_record_names");
  f.publicShape("missing");
  const missing = await f.enrollment();
  await assert.rejects(f.execution.finish(missing.finish), err("upstream_error"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, "missing_record_name");
  assert.equal(f.count("icloud_execution_devices"), 0);
  f.publicShape("lookup");
  const nested = await f.enroll();
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, "lookup_record_name");
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.result, "succeeded");
  await f.execution.revoke(subject, nested.start.deviceId);
  f.publicShape("both");
  await f.enroll();
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, "both_record_names");
  assert.deepEqual(f.sessionCredential(), before);
});

test("explicit legacy public current endpoint proves only exact top-level record name with one fresh token and no caller retry", async t => {
  const f = await setup(t);
  f.env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT = "current";
  await f.browserConnected();
  const before = f.sessionCredential();
  const mismatch = await f.enrollment("other-web-token");
  await assert.rejects(f.execution.finish(mismatch.finish), err("account_mismatch"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.result, "apple_account_mismatch");
  f.publicShape("lookup");
  const nestedOnly = await f.enrollment();
  await assert.rejects(f.execution.finish(nestedOnly.finish), err("upstream_error"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, "missing_record_name");
  f.publicShape("conflict");
  const conflicting = await f.enrollment();
  await assert.rejects(f.execution.finish(conflicting.finish), err("upstream_error"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, "conflicting_record_names");
  for (const [shape, reason] of [["malformed-lookup", "missing_record_name"], ["mixed", "invalid_identity_list"]] as const) {
    f.publicShape(shape);
    const malformed = await f.enrollment();
    await assert.rejects(f.execution.finish(malformed.finish), err("upstream_error"));
    assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleResponse, reason);
  }
  f.publicShape("identity-error");
  const errored = await f.enrollment();
  await assert.rejects(f.execution.finish(errored.finish), err("upstream_error"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.appleError, "ACCESS_DENIED");
  assert.equal(f.count("icloud_execution_devices"), 0);
  f.publicShape("top");
  await f.enroll();
  const status = await f.execution.status(subject);
  assert.equal(status.identityEndpoint, "current");
  assert.equal(status.lastEnrollmentAttempt?.result, "succeeded");
  assert.equal(status.lastEnrollmentAttempt?.appleResponse, "top_level_record_name");
  assert.deepEqual(f.remoteRequests, Array(7).fill(`/database/1/${product.container}/production/public/users/current`));
  assert.deepEqual(f.sessionCredential(), before);
  f.env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT = "private";
  assert.equal((await f.execution.status(subject)).available, false);
});

test("identity diagnostics distinguish HTTP errors, forbidden redirects and a qualification withdrawal without accepting a device", async t => {
  const f = await setup(t);
  await f.browserConnected();
  const before = f.sessionCredential();
  for (const [shape, status, error] of [["http-text", 503, null], ["redirect", 302, null], ["identity-error", 200, "ACCESS_DENIED"]] as const) {
    f.publicShape(shape);
    const pending = await f.enrollment();
    await assert.rejects(f.execution.finish(pending.finish), err("upstream_error"));
    const attempt = (await f.execution.status(subject)).lastEnrollmentAttempt!;
    assert.equal(attempt.result, "apple_request_failed");
    assert.equal(attempt.appleHttpStatus, status);
    assert.equal(attempt.appleError, error);
    assert.equal(attempt.appleResponse, "http_response");
  }
  f.publicShape("top");
  const pending = await f.enrollment();
  f.disableDuringProof();
  await assert.rejects(f.execution.finish(pending.finish), err("unavailable"));
  assert.equal((await f.execution.status(subject)).lastEnrollmentAttempt?.result, "qualification_disabled");
  assert.equal(f.count("icloud_execution_devices"), 0);
  assert.equal(f.count("icloud_execution_enrollments"), 0);
  assert.deepEqual(f.sessionCredential(), before);
});

test("failed bounded diagnostic write preserves the verified caller mismatch and consumes the ticket", async t => {
  const f = await setup(t);
  await f.browserConnected();
  const before = f.sessionCredential();
  f.sql.exec("CREATE TRIGGER reject_execution_diagnostic BEFORE UPDATE OF execution_attempt_at ON icloud_sessions BEGIN SELECT RAISE(ABORT,'fixture diagnostic failure'); END");
  const pending = await f.enrollment("other-web-token");
  await assert.rejects(f.execution.finish(pending.finish), err("account_mismatch"));
  assert.equal(f.count("icloud_execution_devices"), 0);
  assert.equal(f.count("icloud_execution_enrollments"), 0);
  assert.deepEqual(f.sessionCredential(), before);
});

test("verified caller with device persistence conflict records failure without altering browser session", async t => {
  const f = await setup(t);
  await f.browserConnected();
  const before = f.sessionCredential();
  const pending = await f.enrollment();
  const otherDevice = await signer();
  f.sql.prepare("INSERT INTO icloud_execution_devices(product,subject,apple_owner,device_id,public_key,name,created_at) VALUES(?,?,?,?,?,?,?)")
    .run(product.id, subject, owner, "b".repeat(64), otherDevice.publicKey, "Existing device", Date.now());
  await assert.rejects(f.execution.finish(pending.finish), err("invalid_enrollment"));
  const status = await f.execution.status(subject);
  assert.equal(status.lastEnrollmentAttempt?.result, "device_persistence_failed");
  assert.equal(status.lastEnrollmentAttempt?.appleResponse, "top_level_record_name");
  assert.equal(f.count("icloud_execution_devices"), 1);
  assert.equal(f.count("icloud_execution_enrollments"), 0);
  assert.deepEqual(f.sessionCredential(), before);
});

test("identity-only gate permits signed heartbeat, stateless challenge, no replay or job dispatch", async t => {
  const f = await setup(t), device = await f.enroll();
  f.env.ICLOUD_EXECUTION_JOBS_ENABLED = "0";
  for (let i = 0; i < 5; i++) await f.execution.challenge({ deviceId: device.start.deviceId, purpose: "poll" });
  assert.equal(f.count("icloud_execution_replays"), 0);
  const signed = await f.signed(device, "poll", { capabilities });
  assert.equal((await f.execution.poll(signed)).job, null);
  assert.equal((await f.execution.status(subject)).device?.online, true);
  assert.equal(f.count("icloud_execution_replays"), 1);
  await assert.rejects(f.execution.poll(signed), err("invalid_device"));
  await assert.rejects(f.execution.poll(await f.signed(device, "poll", { capabilities: ["arbitrary-tool"] })), err("invalid_input"));
  await assert.rejects(f.queue("delete_journal_record", deleteArgs), err("unavailable"));
  const read = await f.grant("calorie.read"), full = await f.grant("calorie.read calorie.write"), other = await f.grant("calorie.read calorie.write", otherSubject);
  const listed = (await f.rpc(full, "tools/list")).result!.tools!;
  const names = listed.map(tool => tool.name);
  assert.ok(names.includes("begin_device_execution_enrollment"));
  assert.ok(names.includes("get_device_execution_status"));
  const explicit = listed.find(tool => tool.name === "calorie_execute_device_tool")!;
  assert.equal(explicit.inputSchema.type, "object");
  assert.ok(explicit.inputSchema.properties);
  assert.equal(explicit.inputSchema.anyOf, undefined);
  const argsSchema = (explicit.inputSchema.properties as { args: { anyOf: { description: string }[] } }).args;
  for (const tool of capabilities) assert.ok(argsSchema.anyOf.some(variant => variant.description === `Arguments for ${tool}.`));
  const denied = await f.rpc(full, "tools/call", "calorie_execute_device_tool", { tool: "delete_journal_record", args: deleteArgs });
  assert.equal(denied.result!.structuredContent!.error!.code, "unavailable");
  assert.equal(f.count("icloud_execution_jobs"), 0);
  assert.ok(names.includes("get_device_execution_job"));
  assert.equal((await f.rpc(read, "tools/call", "begin_device_execution_enrollment", { confirm: true })).result!.structuredContent!.error!.code, "insufficient_scope");
  assert.ok(!(await f.rpc(other, "tools/list")).result!.tools!.some(tool => tool.name.includes("device_execution")));
});

test("turning off the product write gate prevents an already queued mutation from being claimed", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  const write = (await f.queue("delete_journal_record", deleteArgs))!;
  f.env.ICLOUD_WRITES_ENABLED = "0";
  assert.equal((await f.heartbeat(device)).job, null);
  const read = (await f.queue("get_journal_record", getArgs))!;
  assert.equal((await f.heartbeat(device)).job?.jobId, read.jobId);
  assert.equal((await f.execution.getJob(subject, write.jobId)).state, "queued");
});

test("Anchor owner catalogue publishes all object schemas but cannot dispatch a command while jobs gate is off", async t => {
  const f = await setup(t);
  const anchor = { ...anchorProduct, origin: "https://fixture-anchor-execution.example", audience: "https://mcp.example/anchor/mcp" };
  const worker = createPrivateICloudWorker(anchor, anchorTools, { execution: { specs: anchorExecutionTools } });
  f.env.ICLOUD_EXECUTION_JOBS_ENABLED = "0";
  f.env.ICLOUD_QUALIFICATION_GROUPS = "anchor-commands";
  f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(anchor.id, subject, owner);
  const full = await f.grant("anchor.read anchor.icloud.write", subject, anchor);
  const list = (await f.rpc(full, "tools/list", undefined, undefined, worker, anchor)).result!.tools!;
  for (const [name, spec] of Object.entries(anchorExecutionTools)) {
    const tool = list.find(entry => entry.name === name);
    if (spec.qualificationGroup === "anchor-command-parity") { assert.equal(tool, undefined); continue; }
    assert.ok(tool);
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.oneOf, undefined);
    assert.equal(tool.inputSchema.anyOf, undefined);
  }
  const command = list.find(entry => entry.name === "anchor_execute_command")!;
  const argsSchema = (command.inputSchema.properties as { args: { anyOf: { description: string }[] } }).args;
  assert.ok(argsSchema.anyOf.some(variant => variant.description === "Arguments for create_block."));
  assert.ok(argsSchema.anyOf.some(variant => variant.description === "Arguments for end_focus."));
  assert.ok(!argsSchema.anyOf.some(variant => variant.description === "Arguments for set_three_thing_title."));
  f.env.ICLOUD_QUALIFICATION_GROUPS = "anchor-commands,anchor-command-parity";
  const expanded = (await f.rpc(full, "tools/list", undefined, undefined, worker, anchor)).result!.tools!;
  for (const name of Object.keys(anchorExecutionTools)) {
    const tool = expanded.find(entry => entry.name === name);
    assert.ok(tool);
    assert.equal(tool.inputSchema.type, "object");
  }
  const expandedCommand = expanded.find(entry => entry.name === "anchor_execute_command")!;
  const expandedArgs = (expandedCommand.inputSchema.properties as { args: { anyOf: { description: string }[] } }).args;
  assert.ok(expandedArgs.anyOf.some(variant => variant.description === "Arguments for set_three_thing_title."));
  const direct = expanded.find(entry => entry.name === "anchor_queue_command")!;
  assert.equal(direct.inputSchema.type, "object");
  const directArgs = (direct.inputSchema.properties as { args: { anyOf: { description: string }[] } }).args;
  assert.ok(directArgs.anyOf.some(variant => variant.description === "Arguments for create_actual_entry."));
  const call = { id: uuid, action: "create_block", expectedSessionID: null, confirm: true, args: {
    blockID: uuid, title: "Fixture", plannedStart: "2026-12-21T00:00:00Z", plannedSeconds: 300, kind: "focus", flexibility: "fixed",
  } };
  assert.equal((await f.rpc(full, "tools/call", "anchor_execute_command", call, worker, anchor)).result!.structuredContent!.error!.code, "unavailable");
  const read = await f.grant("anchor.read", subject, anchor);
  assert.equal((await f.rpc(read, "tools/call", "anchor_execute_command", call, worker, anchor)).result!.structuredContent!.error!.code, "insufficient_scope");
  const other = await f.grant("anchor.read anchor.icloud.write", otherSubject, anchor);
  assert.ok(!(await f.rpc(other, "tools/list", undefined, undefined, worker, anchor)).result!.tools!.some(tool => tool.name === "anchor_execute_command"));
  assert.equal(f.count("icloud_execution_jobs"), 0);
});

test("Anchor qualification queues a confirmed owner command, claim requires exact signed device and command group", async t => {
  const f = await setup(t);
  const anchor = { ...anchorProduct, origin: "https://fixture-anchor-execution.example", audience: "https://mcp.example/anchor/mcp" };
  const worker = createPrivateICloudWorker(anchor, anchorTools, { execution: { specs: anchorExecutionTools } });
  const execution = new NativeICloudExecution(anchor, f.env, anchorExecutionTools);
  f.env.ICLOUD_QUALIFICATION_GROUPS = "anchor-commands";
  f.env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT = "current";
  f.env.ICLOUD_EXECUTION_JOBS_ENABLED = "qualification";
  f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(anchor.id, subject, owner);
  const key = await signer(), deviceId = "a".repeat(64);
  f.sql.prepare("INSERT INTO icloud_execution_devices(product,subject,apple_owner,device_id,public_key,name,created_at,last_seen_at,capabilities) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(anchor.id, subject, owner, deviceId, key.publicKey, "Verified fixture", Date.now(), Date.now(), JSON.stringify(["anchor_execute_command"]));
  const full = await f.grant("anchor.read anchor.icloud.write", subject, anchor);
  const read = await f.grant("anchor.read", subject, anchor);
  const other = await f.grant("anchor.read anchor.icloud.write", otherSubject, anchor);
  const input = { id: uuid, action: "create_block", expectedSessionID: null, confirm: true, args: {
    blockID: uuid, title: "Fixture", plannedStart: "2026-12-21T00:00:00Z", plannedSeconds: 300, kind: "focus", flexibility: "fixed",
  } };
  assert.equal((await f.rpc(read, "tools/call", "anchor_execute_command", input, worker, anchor)).result!.structuredContent!.error!.code, "insufficient_scope");
  assert.ok(!(await f.rpc(other, "tools/list", undefined, undefined, worker, anchor)).result!.tools!.some(tool => tool.name === "anchor_execute_command"));
  const queued = (await f.rpc(full, "tools/call", "anchor_execute_command", input, worker, anchor)).result!.structuredContent!.item!;
  assert.equal(queued.state, "queued");
  const poll = async () => {
    const { challenge } = await execution.challenge({ deviceId, purpose: "poll" });
    const payload = JSON.stringify({ capabilities: ["anchor_execute_command"] });
    return execution.poll({ deviceId, challenge, payload, signature: await key.sign("poll", deviceId, challenge, payload, "fleet-icloud-execution-v1", anchor.id) });
  };
  f.env.ICLOUD_QUALIFICATION_GROUPS = "";
  assert.equal((await poll()).job, null);
  f.env.ICLOUD_QUALIFICATION_GROUPS = "anchor-commands";
  const job = (await poll()).job!;
  assert.equal(job.jobId, queued.jobId);
  assert.equal(job.tool, "anchor_execute_command");
  assert.equal(JSON.parse(job.argsJSON).id, uuid.toUpperCase());
  assert.equal((await poll()).job, null);
  const { challenge } = await execution.challenge({ deviceId, purpose: "complete" });
  const payload = JSON.stringify({ jobId: job.jobId, claimId: job.claimId, resultJSON: JSON.stringify({ state: "rejected", errorCode: "consent_changed" }) });
  assert.deepEqual(await execution.complete({ deviceId, challenge, payload, signature: await key.sign("complete", deviceId, challenge, payload, "fleet-icloud-execution-v1", anchor.id) }), { accepted: true });
  // Anchor may already have its local command-ID spool reservation even on a
  // consent rejection; unlike Calorie, keep this product-specific key.
  const duplicate = (await f.rpc(full, "tools/call", "anchor_execute_command", input, worker, anchor)).result!.structuredContent!.item!;
  assert.equal(duplicate.jobId, job.jobId);
  assert.equal(duplicate.state, "rejected");
  assert.equal(f.count("icloud_execution_jobs"), 1);
  assert.deepEqual(f.remoteRequests, []);
});

test("claimed mutation has stable dedupe through browser reconnect, rejects exact invalid receipt, accepts indeterminate receipt and acknowledges replay", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  const queued = (await f.queue("delete_journal_record", deleteArgs, true))!;
  assert.equal(queued.state, "queued");
  const stored = f.sql.prepare("SELECT args_encrypted FROM icloud_execution_jobs WHERE job_id=?").get(queued.jobId)!;
  assert.ok(typeof stored.args_encrypted === "string" && !stored.args_encrypted.includes(uuid));
  await f.browserConnected();
  assert.equal((await f.queue("delete_journal_record", deleteArgs, true))!.jobId, queued.jobId);
  const claim = (await f.heartbeat(device)).job!;
  assert.equal(claim.jobId, queued.jobId);
  assert.deepEqual(JSON.parse(claim.argsJSON), deleteArgs);
  assert.equal((await f.heartbeat(device)).job, null);
  const bad = await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId, resultJSON: JSON.stringify({ state: "applied", resultJSON: JSON.stringify({ ...tombstone, id: "22222222-2222-4222-8222-222222222222" }) }) });
  const rejected = await f.post("complete", bad);
  assert.equal(rejected.status, 422);
  assert.equal((rejected.data.error as { code: string }).code, "execution_result_rejected");
  const malformed = await f.post("complete", await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId, resultJSON: false }));
  assert.equal(malformed.status, 422);
  const resultJSON = JSON.stringify({ state: "indeterminate", errorCode: "result_rejected" });
  assert.deepEqual(await f.execution.complete(await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId, resultJSON })), { accepted: true });
  assert.deepEqual(await f.execution.complete(await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId, resultJSON })), { accepted: true });
  const finished = await f.execution.getJob(subject, claim.jobId);
  assert.equal(finished.state, "indeterminate");
  assert.equal(finished.errorCode, "result_rejected");
  assert.equal(finished.result, null);
  await assert.rejects(f.execution.getJob(otherSubject, claim.jobId), err("not_found"));
  assert.equal((await f.heartbeat(device)).job, null);
});

test("signed definite Calorie rejection permits one new explicit request without reassigning the original claim", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  const rejected = (await f.queue("delete_journal_record", deleteArgs))!;
  const claim = (await f.heartbeat(device)).job!;
  const oldKey = f.sql.prepare("SELECT operation_key FROM icloud_execution_jobs WHERE job_id=?").get(claim.jobId)!.operation_key;
  assert.ok(typeof oldKey === "string");
  const receipt = { jobId: claim.jobId, claimId: claim.claimId, resultJSON: JSON.stringify({ state: "rejected", errorCode: "consent_changed" }) };
  assert.deepEqual(await f.execution.complete(await f.signed(device, "complete", receipt)), { accepted: true });
  assert.equal(f.sql.prepare("SELECT operation_key FROM icloud_execution_jobs WHERE job_id=?").get(claim.jobId)!.operation_key, null);
  const prior = await f.execution.getJob(subject, rejected.jobId);
  assert.equal(prior.state, "rejected");
  assert.equal(prior.errorCode, "consent_changed");
  // Reproduce a previously deployed signed terminal rejection with its old
  // dedupe key still attached. Authenticated cleanup must preserve its claim
  // and receipt while making a new explicit request possible.
  f.sql.prepare("UPDATE icloud_execution_jobs SET operation_key=? WHERE job_id=?").run(oldKey, claim.jobId);
  const retry = (await f.queue("delete_journal_record", deleteArgs))!;
  assert.notEqual(retry.jobId, rejected.jobId);
  const newClaim = (await f.heartbeat(device)).job!;
  assert.equal(newClaim.jobId, retry.jobId);
  assert.notEqual(newClaim.claimId, claim.claimId);
  await f.execution.complete(await f.signed(device, "complete", receipt));
  assert.equal((await f.execution.getJob(subject, rejected.jobId)).state, "rejected");
  assert.equal((await f.execution.getJob(subject, retry.jobId)).state, "claimed");
  assert.deepEqual(await f.execution.complete(await f.signed(device, "complete", {
    jobId: newClaim.jobId, claimId: newClaim.claimId, resultJSON: JSON.stringify({ state: "applied", resultJSON: JSON.stringify(tombstone) }),
  })), { accepted: true });
  assert.equal((await f.queue("delete_journal_record", deleteArgs))!.jobId, retry.jobId);
  assert.equal((await f.heartbeat(device)).job, null);
  assert.equal(f.count("icloud_execution_jobs"), 2);
});

test("only the Calorie definite consent rejection releases keys, preserving expired receipt metadata and uncertain outcomes", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  for (const [state, code] of [["indeterminate", "consent_changed"], ["rejected", "conflict"], ["rejected", "job_expired"], ["rejected", "owner_unavailable"]] as const) {
    const args = { ...deleteArgs, expectedVersion: `${state}-${code}` };
    const original = (await f.queue("delete_journal_record", args))!;
    const claim = (await f.heartbeat(device)).job!;
    await f.execution.complete(await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId,
      resultJSON: JSON.stringify({ state, errorCode: code }) }));
    assert.equal((await f.queue("delete_journal_record", args))!.jobId, original.jobId);
  }
  const expiredArgs = { ...deleteArgs, expectedVersion: "expired-receipt" };
  const old = (await f.queue("delete_journal_record", expiredArgs))!;
  const expired = (await f.heartbeat(device)).job!;
  const oldKey = f.sql.prepare("SELECT operation_key FROM icloud_execution_jobs WHERE job_id=?").get(expired.jobId)!.operation_key;
  assert.ok(typeof oldKey === "string");
  await f.execution.complete(await f.signed(device, "complete", { jobId: expired.jobId, claimId: expired.claimId,
    resultJSON: JSON.stringify({ state: "rejected", errorCode: "consent_changed" }) }));
  f.sql.prepare("UPDATE icloud_execution_jobs SET operation_key=?,receipt_expires_at=0 WHERE job_id=?").run(oldKey, expired.jobId);
  assert.equal((await f.queue("delete_journal_record", expiredArgs))!.jobId, old.jobId);
});

test("historical rejection reconciliation never releases a previous revoked device claim", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  const original = (await f.queue("delete_journal_record", deleteArgs))!;
  const claim = (await f.heartbeat(device)).job!;
  const oldKey = f.sql.prepare("SELECT operation_key FROM icloud_execution_jobs WHERE job_id=?").get(claim.jobId)!.operation_key;
  assert.ok(typeof oldKey === "string");
  await f.execution.complete(await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId,
    resultJSON: JSON.stringify({ state: "rejected", errorCode: "consent_changed" }) }));
  f.sql.prepare("UPDATE icloud_execution_jobs SET operation_key=? WHERE job_id=?").run(oldKey, claim.jobId);
  await f.execution.revoke(subject, device.start.deviceId);
  const replacement = await f.enroll();
  await f.heartbeat(replacement);
  assert.equal((await f.queue("delete_journal_record", deleteArgs))!.jobId, original.jobId);
  assert.equal((await f.heartbeat(replacement)).job, null);
});

test("expired claimed operation is never reassigned, exact late receipt resolves within retention, and signed expiry returns 410", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  const queued = (await f.queue("delete_journal_record", deleteArgs))!;
  const claim = (await f.heartbeat(device)).job!;
  f.sql.prepare("UPDATE icloud_execution_jobs SET expires_at=0 WHERE job_id=?").run(claim.jobId);
  assert.equal((await f.heartbeat(device)).job, null);
  assert.equal((await f.execution.getJob(subject, queued.jobId)).state, "indeterminate");
  const payload = { jobId: claim.jobId, claimId: claim.claimId, resultJSON: JSON.stringify({ state: "applied", resultJSON: JSON.stringify(tombstone) }) };
  assert.deepEqual(await f.execution.complete(await f.signed(device, "complete", payload)), { accepted: true });
  assert.deepEqual((await f.execution.getJob(subject, claim.jobId)).result, tombstone);
  const stored = f.sql.prepare("SELECT result_encrypted,args_encrypted FROM icloud_execution_jobs WHERE job_id=?").get(claim.jobId)!;
  assert.equal(stored.args_encrypted, null);
  assert.ok(typeof stored.result_encrypted === "string" && !stored.result_encrypted.includes(uuid));
  f.sql.prepare("UPDATE icloud_execution_jobs SET receipt_expires_at=0 WHERE job_id=?").run(claim.jobId);
  const expired = await f.post("complete", await f.signed(device, "complete", { ...payload, claimId: "a".repeat(64) }));
  assert.equal(expired.status, 410);
  assert.equal((expired.data.error as { code: string }).code, "execution_job_expired");
  await f.execution.cleanup();
  assert.equal((await f.execution.getJob(subject, claim.jobId)).result, null);
});

test("a queued mutation known to be unclaimed releases its operation key on expiry or revoke", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  const first = (await f.queue("delete_journal_record", deleteArgs))!;
  f.sql.prepare("UPDATE icloud_execution_jobs SET expires_at=0 WHERE job_id=?").run(first.jobId);
  const second = (await f.queue("delete_journal_record", deleteArgs))!;
  assert.notEqual(second.jobId, first.jobId);
  assert.equal((await f.execution.getJob(subject, first.jobId)).state, "rejected");
  await f.execution.revoke(subject, device.start.deviceId);
  const next = await f.enroll();
  await f.heartbeat(next);
  const third = (await f.queue("delete_journal_record", deleteArgs))!;
  assert.notEqual(third.jobId, second.jobId);
  assert.equal((await f.execution.getJob(subject, second.jobId)).state, "rejected");
  assert.equal((await f.heartbeat(next)).job?.jobId, third.jobId);
});

test("revoke erases queued payloads, preserves mutation dedupe tombstones and invalidates old device", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  const job = (await f.queue("delete_journal_record", deleteArgs))!;
  const claim = (await f.heartbeat(device)).job!;
  await assert.rejects(f.execution.challenge({ deviceId: "0".repeat(64), purpose: "poll" }), err("invalid_device"));
  assert.deepEqual(await f.execution.revoke(otherSubject, device.start.deviceId), { revoked: false });
  assert.deepEqual(await f.execution.selfRevoke(await f.signed(device, "revoke", {})), { revoked: true });
  await assert.rejects(f.execution.challenge({ deviceId: device.start.deviceId, purpose: "complete" }), err("invalid_device"));
  assert.equal((await f.execution.getJob(subject, claim.jobId)).state, "indeterminate");
  const next = await f.enroll();
  await f.heartbeat(next);
  assert.equal((await f.queue("delete_journal_record", deleteArgs))!.jobId, job.jobId);
  assert.equal((await f.heartbeat(next)).job, null);
  f.sql.prepare("DELETE FROM icloud_sessions WHERE product=? AND subject=?").run(product.id, subject);
  assert.equal(f.count("icloud_execution_devices"), 0);
  assert.equal(f.count("icloud_execution_jobs"), 0);
});

test("automatic fallback with absent token uses only expired leases; browser restoration can retry an unclaimed expiry", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  f.sql.prepare("UPDATE icloud_sessions SET lease_id='active',lease_until=? WHERE product=? AND subject=?").run(Date.now() + 60_000, product.id, subject);
  assert.equal(await f.queue("delete_journal_record", deleteArgs, true), null);
  f.sql.prepare("UPDATE icloud_sessions SET lease_until=0 WHERE product=? AND subject=?").run(product.id, subject);
  const job = (await f.queue("delete_journal_record", deleteArgs, true))!;
  assert.equal(job.state, "queued");
  f.sql.prepare("UPDATE icloud_execution_jobs SET expires_at=0 WHERE job_id=?").run(job.jobId);
  await f.browserConnected();
  assert.equal(await f.queue("delete_journal_record", deleteArgs, true), null);
  assert.equal((await f.execution.getJob(subject, job.jobId)).state, "rejected");
});

test("Calorie explicit qualification queues despite direct credential, automatic fallback only before direct dispatch", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  await f.browserConnected();
  const full = await f.grant("calorie.read calorie.write");
  const ownerRead = await f.grant("calorie.read");
  const other = await f.grant("calorie.read calorie.write", otherSubject);
  assert.ok(!(await f.rpc(other, "tools/list")).result!.tools!.some(tool => tool.name === "calorie_execute_device_tool"));
  const otherFallback = await f.rpc(other, "tools/call", "get_journal_record", getArgs);
  assert.equal(otherFallback.result!.structuredContent!.error!.code, "reconnect_required");
  assert.equal(f.count("icloud_execution_jobs"), 0);
  const rejectedExplicit = await f.rpc(ownerRead, "tools/call", "calorie_execute_device_tool", { tool: "delete_journal_record", args: deleteArgs });
  assert.equal(rejectedExplicit.result!.structuredContent!.error!.code, "insufficient_scope");
  const explicit = await f.rpc(full, "tools/call", "calorie_execute_device_tool", { tool: "get_journal_record", args: getArgs });
  assert.equal(explicit.result!.structuredContent!.item!.state, "queued");
  const claim = (await f.heartbeat(device)).job!;
  assert.equal(claim.tool, "get_journal_record");
  await f.execution.complete(await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId, resultJSON: JSON.stringify({ state: "read", resultJSON: JSON.stringify(tombstone) }) }));
  assert.equal(f.count("icloud_execution_jobs"), 1);
  const healthy = await f.rpc(full, "tools/call", "get_journal_record", getArgs);
  assert.equal(healthy.result!.isError, false);
  assert.deepEqual(healthy.result!.structuredContent!.item, tombstone);
  assert.equal(f.count("icloud_execution_jobs"), 1);
  f.rejectDirect();
  const direct = await f.rpc(full, "tools/call", "get_journal_record", getArgs);
  assert.equal(direct.result!.isError, true);
  assert.equal(f.count("icloud_execution_jobs"), 1);
  assert.ok(f.remoteRequests.some(path => path.includes("/private/")));
  await f.browserConnected(false);
  const automatic = await f.rpc(full, "tools/call", "get_journal_record", getArgs);
  assert.equal(automatic.result!.structuredContent!.item!.state, "queued");
  const unsupported = await f.rpc(full, "tools/call", "calorie_execute_device_tool", { tool: "get_journal_record", args: { kind: "profile" } });
  assert.equal(unsupported.result!.isError, true);
  assert.equal(f.count("icloud_execution_jobs"), 2);
});

test("Calorie saved-food receipt matches exact requested entry, food, serving, meal and timestamp", () => {
  const spec = tools.log_saved_food;
  const foodId = "22222222-2222-4222-8222-222222222222";
  const args = { id: uuid, foodId, servings: 1.25, meal: "Snack", timestamp: "2026-12-21T00:00:00.100Z", confirm: true };
  const data = { foodID: foodId, foodName: "Fixture", meal: "Snack", timestamp: "2026-12-21T00:00:00Z", servings: 1.25,
    nutrients: { calories: 25, protein: 2.5, carbohydrates: 3.75, fat: 0, fibre: 1.25 } };
  const receipt = { kind: "foodEntry", id: uuid, version: "v1", modifiedAt: 1760000000000, data };
  spec.validateResult(args, receipt, "applied", null);
  for (const patch of [{ foodID: uuid }, { servings: 2 }, { meal: "Lunch" }, { timestamp: "2026-12-21T00:01:00Z" }]) {
    assert.throws(() => spec.validateResult(args, { ...receipt, data: { ...data, ...patch } }, "applied", null));
  }
});

test("Anchor schemas constrain device arguments and result, gateway exposure has separate identity/jobs/write gates", () => {
  const spec = anchorExecutionTools.anchor_execute_command!;
  assert.equal((spec.catalogueSchema as { type: string }).type, "object");
  assert.ok((spec.catalogueSchema as { properties: object }).properties);
  assert.equal((spec.catalogueSchema as { oneOf?: object }).oneOf, undefined);
  const input = spec.parse({ id: uuid, action: "create_block", expectedSessionID: null, confirm: true, args: { blockID: uuid, title: "Task", plannedStart: "2026-12-21T00:00:00Z", plannedSeconds: 300, kind: "focus", flexibility: "fixed" } });
  assert.equal(spec.operationKey(input), uuid.toUpperCase());
  assert.throws(() => spec.parse({ ...input, targetDeviceID: uuid }));
  assert.throws(() => spec.parse({ ...input, expectedSessionID: uuid }));
  const plan = anchorExecutionTools.anchor_get_native_plan_block!;
  const version = "2026-12-21T00:00:00.000Z";
  const data = { title: "Task", plannedStart: version, plannedSeconds: 300, kindRaw: "focus", flexibilityRaw: "fixed", stateRaw: "planned", updatedAt: version, projectID: null, templateID: null, templateOccurrenceDay: null, isTemplateOverride: false };
  plan.validateResult({ id: uuid }, { id: uuid, version, expectedUpdatedAt: version, data }, "read", null);
  assert.throws(() => plan.validateResult({ id: uuid }, { id: uuid, version, expectedUpdatedAt: version, data: { ...data, notes: "secret" } }, "read", null));
  const anchor = HOSTED_ROUTES["/anchor/mcp"]!, calorie = HOSTED_ROUTES["/calorie/mcp"]!;
  const identity = routeForActivation(anchor, ["anchor", "anchor-icloud", "anchor-icloud-read", "anchor-icloud-commands", "anchor-icloud-execution"]);
  assert.ok(identity.toolScopes?.begin_device_execution_enrollment);
  assert.ok(!identity.toolScopes?.anchor_execute_command);
  assert.deepEqual(identity.toolScopes?.get_device_execution_job, ["anchor.read"]);
  const jobs = routeForActivation(anchor, ["anchor", "anchor-icloud", "anchor-icloud-read", "anchor-icloud-commands", "anchor-icloud-execution", "anchor-icloud-execution-jobs"]);
  assert.deepEqual(jobs.toolScopes?.anchor_execute_command, ["anchor.read", "anchor.icloud.write"]);
  const read = routeForActivation(calorie, ["calorie-icloud-execution"]);
  assert.ok(read.toolScopes?.get_device_execution_job);
  assert.ok(!read.toolScopes?.calorie_execute_device_tool);
  const catalogue = routeForActivation(calorie, ["calorie", "calorie-icloud-execution", "calorie-icloud-execution-jobs"]);
  assert.deepEqual(catalogue.toolScopes?.calorie_execute_device_tool, ["calorie.read", "calorie.write"]);
});

async function hostedFixture(t: TestContext) {
  const f = await setup(t);
  f.env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT = "current";
  let state: HostedAuthority = { epoch: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", consentRevision: 1, nativeRevision: 1,
    state: "staging", sequence: 0, mcpAllowed: false, nativeAllowed: true };
  let prepareCalls = 0, failPrepare = false, failRecovery = false, failTool = false, failErase = false, failAuthorize = false;
  let erasedManifest: string | null = null;
  let currentMigration: string | null = null;
  let lastRecovery: { id: string; revision: number } | null = null;
  const calls: { tool: string; authorization: string; epoch: string; consentRevision: number; args: unknown }[] = [];
  const principal = { issuer: f.env.AUTH0_ISSUER, subject, appleOwnerFingerprint: await digest(owner) };
  function check(p: HostedPrincipal) { assert.deepEqual(p, principal); }
  const success = (data: unknown) => ({ ok: true, data });
  const service: CalorieHostedJournalService = {
    async prepare(p, input) {
      check(p); ++prepareCalls;
      if (currentMigration === null || currentMigration !== input.migrationId && state.state === "cancelled") {
        if (currentMigration !== null) state = { ...state, epoch: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", state: "staging", nativeAllowed: true };
        currentMigration = input.migrationId;
      }
      assert.equal(input.migrationId, currentMigration);
      if (failPrepare) { failPrepare = false; throw new Error("synthetic lost prepare acknowledgement"); }
      return success({ ...state });
    },
    async authority(p) { check(p); return success({ ...state }); },
    async stage(p, input) {
      check(p); assert.equal(input.nativeRevision, state.nativeRevision); assert.equal(input.epoch, state.epoch); assert.equal(state.state, "staging");
      return success({ records: input.records.map(row => ({ kind: row.kind, id: row.id, version: state.epoch, modifiedAt: row.sourceModifiedAt, payload: row.payload })), sequence: input.records.length });
    },
    async activate(p, input) {
      check(p); assert.equal(input.nativeRevision, state.nativeRevision); assert.equal(input.epoch, state.epoch);
      state = { ...state, state: "active", mcpAllowed: true, sequence: input.count };
      return success({ ...state });
    },
    async nativeCommit(p, input) {
      check(p); assert.equal(input.nativeRevision, state.nativeRevision); assert.equal(input.epoch, state.epoch);
      return success({ records: [], sequence: state.sequence });
    },
    async changes(p, input) {
      check(p); assert.equal(input.nativeRevision, state.nativeRevision); assert.equal(input.epoch, state.epoch);
      return success({ changes: [], nextCursor: input.cursor, hasMore: false });
    },
    async abort(p, input) {
      check(p); assert.equal(input.nativeRevision, state.nativeRevision); assert.equal(state.state, "staging");
      state = { ...state, state: "cancelled", nativeAllowed: false }; return success({ ...state });
    },
    async revokeNative(p, input) {
      check(p); assert.equal(input.nativeRevision, state.nativeRevision);
      state = { ...state, nativeRevision: state.nativeRevision + 1, nativeAllowed: false }; return success({ ...state });
    },
    async authorizeMcp(p, input) {
      check(p); assert.equal(input.epoch, state.epoch); assert.equal(input.confirm, true);
      assert.equal(state.state, "active"); assert.equal(input.nativeRevision, state.nativeRevision);
      if (state.mcpAllowed) {
        if (state.consentRevision !== input.consentRevision + 1) return { ok: false, error: { code: "consent_changed" } };
      } else {
        if (state.consentRevision !== input.consentRevision) return { ok: false, error: { code: "consent_changed" } };
        state = { ...state, consentRevision: state.consentRevision + 1, mcpAllowed: true };
        if (failAuthorize) { failAuthorize = false; throw new Error("synthetic lost MCP authorization acknowledgement"); }
      }
      return success({ ...state });
    },
    async erase(p, input) {
      check(p); assert.equal(input.epoch, state.epoch); assert.equal(input.confirm, true);
      const manifest = JSON.stringify(input);
      if (state.state === "frozen") {
        if (erasedManifest !== manifest) return { ok: false, error: { code: "conflict" } };
      } else {
        assert.equal(state.state, "active"); assert.equal(input.nativeRevision, state.nativeRevision);
        if (input.sequence !== state.sequence || input.count !== 3 || input.digest !== "a".repeat(64)) return { ok: false, error: { code: "conflict" } };
        erasedManifest = manifest;
        state = { ...state, state: "frozen", nativeAllowed: false, mcpAllowed: false, nativeRevision: state.nativeRevision + 1, consentRevision: state.consentRevision + 1 };
        if (failErase) { failErase = false; throw new Error("synthetic lost erasure acknowledgement"); }
      }
      return success({ ...state });
    },
    async reauthorizeNative(p, input) {
      check(p); assert.equal(input.epoch, state.epoch); assert.ok(["staging","active"].includes(state.state));
      if (lastRecovery?.id === input.recoveryId) assert.equal(lastRecovery.revision, state.nativeRevision);
      else {
        assert.equal(input.expectedNativeRevision, state.nativeRevision);
        state = { ...state, nativeRevision: state.nativeRevision + 1, nativeAllowed: true };
        lastRecovery = { id: input.recoveryId, revision: state.nativeRevision };
      }
      if (failRecovery) { failRecovery = false; throw new Error("synthetic lost recovery acknowledgement"); }
      return success({ ...state });
    },
    async tool(p, input) {
      check(p); assert.equal(input.epoch, state.epoch); assert.equal(input.consentRevision, state.consentRevision);
      calls.push(input);
      if (failTool) throw new Error("synthetic lost committed response");
      const read = input.tool === "get_journal_record";
      return { ok: true, state: read ? "read" : "applied", data: tombstone };
    },
    async revokeMcp(p, input) {
      check(p); assert.equal(input.epoch, state.epoch); assert.equal(input.consentRevision, state.consentRevision);
      state = { ...state, consentRevision: state.consentRevision + 1, mcpAllowed: false };
      return success({ ...state });
    },
  };
  const env = Object.assign(f.env, { CALORIE_HOSTED_JOURNAL_ENABLED: "qualification", CALORIE_HOSTED_JOURNAL: service as CalorieHostedJournalService | undefined });
  const hosted = new CalorieHostedJournal(product, env);
  const worker = createPrivateICloudWorker(product, calorieTools, { hostedJournal: true, execution: { specs: tools, automatic: true } });
  const full = await f.grant("calorie.read calorie.write"), read = await f.grant("calorie.read"), other = await f.grant("calorie.read calorie.write", otherSubject);
  async function rpc(token: string, name: string, args: object = {}) { return f.rpc(token, "tools/call", name, args, worker); }
  async function post(path: string, body: object) {
    const response = await worker.fetch(new Request(product.origin + "/icloud/hosted/" + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }), env);
    return { status: response.status, data: await response.json() as Record<string, unknown> };
  }
  async function enrollment(webToken = "owner-web-token", recovery = false) {
    const result = await rpc(full, recovery ? "begin_hosted_device_recovery" : "begin_hosted_journal_migration", { confirm: true });
    const ticket = result.result!.structuredContent!.item!.ticket as string;
    const key = await signer();
    const start = await post("enroll/start", { ticket, publicKey: key.publicKey });
    assert.equal(start.status, 200);
    assert.equal(start.data.apiToken, env.ICLOUD_NATIVE_API_TOKEN);
    assert.equal(start.data.appleOwnerFingerprint, await digest(owner));
    const deviceId = start.data.deviceId as string, challenge = start.data.challenge as string;
    const signature = await key.sign("enroll", deviceId, challenge, webToken, "fleet-icloud-hosted-v1");
    return { key, deviceId, finish: { ticket, deviceId, challenge, webToken, signature } };
  }
  async function signed(device: Awaited<ReturnType<typeof enrollment>>, action: string, args: object) {
    const challenge = await post("challenge", { deviceId: device.deviceId, purpose: action });
    assert.equal(challenge.status, 200);
    const value = challenge.data.challenge as string, payload = JSON.stringify(args);
    return { deviceId: device.deviceId, challenge: value, payload, signature: await device.key.sign(action, device.deviceId, value, payload, "fleet-icloud-hosted-v1") };
  }
  async function native(device: Awaited<ReturnType<typeof enrollment>>, action: string, args: object) {
    return post(action, await signed(device, action, args));
  }
  return { ...f, env, hosted, service, full, read, other, rpc, post, enrollment, native, signed, calls, actualRpc: f.rpc,
    state: () => state, prepareCalls: () => prepareCalls,
    failPrepare() { failPrepare = true; }, failRecovery() { failRecovery = true; }, failTool() { failTool = true; }, failErase() { failErase = true; }, failAuthorize() { failAuthorize = true; } };
}

test("hosted authority verifies the native Apple owner, atomically fences direct and relay routes, and never falls back", async t => {
  const f = await hostedFixture(t);
  assert.equal((await f.rpc(f.read, "begin_hosted_journal_migration", { confirm: true })).result!.structuredContent!.error!.code, "insufficient_scope");
  assert.ok((await f.rpc(f.other, "begin_hosted_journal_migration", { confirm: true })).error);
  await f.browserConnected();
  const existing = await f.enroll();
  await f.heartbeat(existing);
  const queued = await f.queue("delete_journal_record", deleteArgs);
  assert.equal(queued?.state, "queued");
  const wrong = await f.enrollment("other-web-token");
  assert.equal((await f.post("enroll/finish", wrong.finish)).status, 403);
  assert.equal(f.count("icloud_execution_devices"), 1);
  assert.equal(f.prepareCalls(), 0);
  const device = await f.enrollment();
  const finished = await f.post("enroll/finish", device.finish);
  assert.equal(finished.status, 200);
  assert.equal((finished.data.authority as HostedAuthority).state, "staging");
  assert.equal(f.prepareCalls(), 1);
  assert.equal(f.count("icloud_execution_devices"), 0);
  assert.equal(f.count("icloud_execution_jobs"), 0);
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM icloud_sessions WHERE subject=?").get(subject)!.count, 0);
  assert.throws(() => f.sql.prepare("INSERT INTO icloud_sessions (product,subject,apple_owner) VALUES (?,?,?)").run(product.id, subject, owner), /hosted authority fenced/);
  assert.throws(() => f.sql.prepare("INSERT INTO icloud_sessions (product,subject,apple_owner) VALUES (?,?,?)").run(product.id, "google-oauth2|third", owner), /hosted authority fenced/);
  assert.equal((await f.rpc(f.full, "get_journal_record", getArgs)).result!.structuredContent!.error!.code, "consent_changed");
  const replayProof = await f.post("enroll/finish", device.finish);
  assert.equal(replayProof.status, 403);
  const stage = await f.native(device, "stage", { epoch: f.state().epoch, requestId: uuid,
    records: [{ kind: "food", id: uuid, sourceModifiedAt: -1000, payload: null }] });
  assert.equal(stage.status, 200);
  const activated = await f.native(device, "activate", { epoch: f.state().epoch, count: 3, digest: "a".repeat(64) });
  assert.equal(activated.status, 200);
  assert.equal(f.sql.prepare("SELECT state FROM icloud_hosted_authorities").get()!.state, "hosted");
  assert.equal((await f.rpc(f.full, "delete_journal_record", deleteArgs)).result!.structuredContent!.item!.version, "v2");
  assert.deepEqual(f.calls[0], { tool: "delete_journal_record", authorization: `Bearer ${f.full}`, epoch: f.state().epoch, consentRevision: 1, args: deleteArgs });
  assert.equal((await f.rpc(f.read, "delete_journal_record", deleteArgs)).result!.structuredContent!.error!.code, "insufficient_scope");
  assert.equal(f.calls.length, 1);
  assert.equal((await f.rpc(f.full, "delete_journal_record", { ...deleteArgs, confirm: false })).result!.structuredContent!.error!.code, "invalid_input");
  assert.equal(f.calls.length, 1);
  const actual = await f.actualRpc(f.full, "tools/call", "get_journal_record", getArgs, calorieWorker, calorieProduct);
  assert.equal((actual.result!.structuredContent as Record<string, unknown>).retrievalMode, "hosted-journal");
  assert.equal((actual.result!.structuredContent as Record<string, unknown>).commitState, "read");
  assert.deepEqual(actual.result!.structuredContent!.item, tombstone);
  assert.equal((await f.rpc(f.full, "calorie_execute_device_tool", { tool: "delete_journal_record", args: deleteArgs })).result!.structuredContent!.error!.code, "unsupported");
  assert.equal((await f.rpc(f.full, "connect_icloud")).result!.structuredContent!.error!.code, "unsupported");
  const challenge = await f.signed(device, "changes", { epoch: f.state().epoch, cursor: 0, limit: 20 });
  assert.equal((await f.post("changes", challenge)).status, 200);
  assert.equal((await f.post("changes", challenge)).status, 403);
  f.env.CALORIE_HOSTED_JOURNAL_ENABLED = "0";
  const disabled = (await f.rpc(f.full, "get_hosted_journal_status")).result!.structuredContent!.item!;
  assert.equal(disabled.connected, false);
  assert.equal(disabled.journalReady, false);
  assert.equal(disabled.availabilityReason, "hosted_disabled");
  const undispatchedCount = f.calls.length;
  assert.equal((await f.rpc(f.full, "get_journal_record", getArgs)).result!.structuredContent!.error!.code, "consent_changed");
  assert.equal(f.calls.length, undispatchedCount);
  f.env.CALORIE_HOSTED_JOURNAL_ENABLED = "qualification";
  f.failTool();
  assert.equal((await f.rpc(f.full, "delete_journal_record", deleteArgs)).result!.structuredContent!.error!.code, "indeterminate");
  f.env.CALORIE_HOSTED_JOURNAL = undefined;
  assert.equal((await f.rpc(f.full, "get_journal_record", getArgs)).result!.structuredContent!.error!.code, "unavailable");
  assert.ok(f.remoteRequests.every(path => path.endsWith("/public/users/current")));
  assert.equal((await f.rpc(f.other, "get_icloud_connection")).result!.structuredContent!.item!.connected, false);
});

test("hosted freeze rolls back an unexpectedly ignored old session deletion", async t => {
  const f=await hostedFixture(t),device=await f.enrollment();
  f.sql.exec("CREATE TRIGGER fixture_ignore_old_session_delete BEFORE DELETE ON icloud_sessions WHEN OLD.subject='google-oauth2|fixture-owner' BEGIN SELECT RAISE(IGNORE); END");
  const denied=await f.post("enroll/finish",device.finish);
  assert.equal(denied.status,503);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_hosted_authorities").get()!.count,0);
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM icloud_sessions WHERE subject=?").get(subject)!.count,1);
  assert.equal(f.prepareCalls(),0);
  f.sql.exec("DROP TRIGGER fixture_ignore_old_session_delete");
  const retry=await f.enrollment();
  assert.equal((await f.post("enroll/finish",retry.finish)).status,200);
  assert.equal(f.prepareCalls(),1);
});

test("hosted freeze refuses live direct lease and unresolved claimed device job", async t => {
  const f = await hostedFixture(t);
  f.sql.prepare("UPDATE icloud_sessions SET lease_id='fixture',lease_until=? WHERE subject=?").run(Date.now() + 60_000, subject);
  const pending = await f.enrollment();
  assert.equal((await f.post("enroll/finish", pending.finish)).status, 409);
  assert.equal(f.prepareCalls(), 0);
  f.sql.prepare("UPDATE icloud_sessions SET lease_id=NULL,lease_until=0 WHERE subject=?").run(subject);
  const old = await f.enroll(); await f.heartbeat(old);
  await f.queue("delete_journal_record", deleteArgs);
  assert.ok((await f.heartbeat(old)).job);
  const second = await f.enrollment();
  assert.equal((await f.post("enroll/finish", second.finish)).status, 409);
  assert.equal(f.count("icloud_execution_devices"), 1);
  assert.equal(f.count("icloud_execution_jobs"), 1);
  assert.equal(f.prepareCalls(), 0);
});

test("hosted lost prepare acknowledgement is recoverable; explicit staging abort restores only the exact old pin", async t => {
  const f = await hostedFixture(t);
  const device = await f.enrollment(); f.failPrepare();
  assert.equal((await f.post("enroll/finish", device.finish)).status, 503);
  // Fence remains despite uncertain product acknowledgement.
  assert.equal(f.sql.prepare("SELECT state FROM icloud_hosted_authorities").get()!.state, "preparing");
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM icloud_sessions WHERE subject=?").get(subject)!.count, 0);
  const recovered = await f.native(device, "status", {});
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.nativeAllowed, true);
  const cancelled = await f.native(device, "abort", { epoch: f.state().epoch });
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.data.state, "cancelled");
  assert.equal(f.sql.prepare("SELECT state FROM icloud_hosted_authorities").get()!.state, "aborted");
  assert.throws(() => f.sql.prepare("INSERT INTO icloud_sessions (product,subject,apple_owner) VALUES (?,?,?)").run(product.id, subject, "different-apple"), /hosted authority fenced/);
  f.sql.prepare("INSERT INTO icloud_sessions (product,subject,apple_owner) VALUES (?,?,?)").run(product.id, subject, owner);
  const status = await f.native(device, "status", {});
  assert.equal(status.data.state, "cancelled");
  assert.equal((await f.post("challenge", { deviceId: device.deviceId, purpose: "commit" })).status, 403);
  const next = await f.enrollment();
  const restarted = await f.post("enroll/finish", next.finish);
  assert.equal(restarted.status, 200);
  assert.equal((restarted.data.authority as HostedAuthority).epoch, "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb");
});

test("hosted native replacement recovery survives lost acknowledgement and MCP revocation preserves the hosted authority", async t => {
  const f = await hostedFixture(t);
  const initial = await f.enrollment();
  assert.equal((await f.post("enroll/finish", initial.finish)).status, 200);
  assert.equal((await f.native(initial, "activate", { epoch: f.state().epoch, count: 3, digest: "a".repeat(64) })).status, 200);
  const replacement = await f.enrollment("owner-web-token", true);
  f.failRecovery();
  assert.equal((await f.post("enroll/finish", replacement.finish)).status, 503);
  assert.equal((await f.post("challenge", { deviceId: initial.deviceId, purpose: "commit" })).status, 403);
  const recovered = await f.native(replacement, "status", {});
  assert.equal(recovered.status, 200);
  assert.equal(recovered.data.nativeRevision, 2);
  assert.equal((await f.post("challenge", { deviceId: initial.deviceId, purpose: "status" })).status, 403);
  f.env.ICLOUD_WRITES_ENABLED = "0";
  assert.equal((await f.rpc(f.full, "revoke_hosted_journal_access", { confirm: true })).result!.structuredContent!.item!.mcpAllowed, false);
  const revokeAgain = t.mock.method(f.service, "revokeMcp", async () => { throw new Error("must not resubmit a revoked grant"); });
  assert.equal((await f.rpc(f.full, "revoke_hosted_journal_access", { confirm: true })).result!.structuredContent!.item!.mcpAllowed, false);
  assert.equal(revokeAgain.mock.callCount(), 0);
  assert.equal((await f.rpc(f.full, "get_journal_record", getArgs)).result!.structuredContent!.error!.code, "consent_changed");
  assert.equal((await f.native(replacement, "changes", { epoch: f.state().epoch, cursor: 0, limit: 20 })).status, 200);
  const revoked = await f.native(replacement, "revoke", { epoch: f.state().epoch });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.data.nativeAllowed, false);
  assert.equal((await f.native(replacement, "status", {})).data.nativeAllowed, false);
  assert.equal((await f.native(replacement, "changes", { epoch: f.state().epoch, cursor: 0, limit: 20 })).status, 403);
  assert.equal(f.sql.prepare("SELECT state FROM icloud_hosted_authorities").get()!.state, "hosted");
  assert.throws(() => f.sql.prepare("INSERT INTO icloud_sessions (product,subject,apple_owner) VALUES (?,?,?)").run(product.id, subject, owner), /hosted authority fenced/);
});


test("hosted staging replacement recovers the same epoch and can explicitly abort without old-key access", async t => {
  const f = await hostedFixture(t);
  const initial = await f.enrollment();
  assert.equal((await f.post("enroll/finish", initial.finish)).status, 200);
  const epoch = f.state().epoch;
  const replacement = await f.enrollment("owner-web-token", true);
  const replaced = await f.post("enroll/finish", replacement.finish);
  assert.equal(replaced.status, 200);
  const state = replaced.data.authority as HostedAuthority;
  assert.equal(state.state, "staging");
  assert.equal(state.epoch, epoch);
  assert.equal(state.nativeRevision, 2);
  assert.equal((await f.post("challenge", { deviceId: initial.deviceId, purpose: "status" })).status, 403);
  assert.equal((await f.native(replacement, "abort", { epoch })).data.state, "cancelled");
  assert.equal(f.sql.prepare("SELECT state FROM icloud_hosted_authorities").get()!.state, "aborted");
});


test("hosted gateway marker exposes only exact scoped control tools and otherwise preserves the Calorie route", () => {
  const base = HOSTED_ROUTES["/calorie/mcp"]!;
  const unchanged = routeForActivation(base, ["calorie"]);
  assert.ok(unchanged.kind === "native" && base.kind === "native");
  assert.equal(unchanged.upstreamUrl, base.upstreamUrl);
  assert.equal(unchanged.toolScopes?.begin_hosted_journal_migration, undefined);
  const activated = routeForActivation(base, ["calorie", "calorie-hosted-journal"]);
  assert.deepEqual(activated.toolScopes?.begin_hosted_journal_migration, ["calorie.read", "calorie.write"]);
  assert.deepEqual(activated.toolScopes?.begin_hosted_device_recovery, ["calorie.read", "calorie.write"]);
  assert.deepEqual(activated.toolScopes?.get_hosted_journal_status, ["calorie.read"]);
  assert.deepEqual(activated.toolScopes?.revoke_hosted_journal_access, ["calorie.read", "calorie.write"]);
  const readOnly = routeForActivation(base, ["calorie-hosted-journal"]);
  assert.equal(readOnly.toolScopes?.begin_hosted_journal_migration, undefined);
  assert.equal(readOnly.toolScopes?.begin_hosted_device_recovery, undefined);
  assert.equal(readOnly.toolScopes?.revoke_hosted_journal_access, undefined);
});


test("hosted tool receipts fit the shared MCP response boundary and oversized writes stay indeterminate", async t => {
  const f = await hostedFixture(t);
  const initial = await f.enrollment();
  assert.equal((await f.post("enroll/finish", initial.finish)).status, 200);
  await f.native(initial, "activate", { epoch: f.state().epoch, count: 3, digest: "a".repeat(64) });
  t.mock.method(f.service, "tool", async (_principal: HostedPrincipal, input: Parameters<CalorieHostedJournalService["tool"]>[1]) => ({
    ok: true, state: input.tool === "get_journal_record" ? "read" : "applied", data: { huge: "x".repeat(300_001) },
  }));
  assert.equal((await f.rpc(f.full, "get_journal_record", getArgs)).result!.structuredContent!.error!.code, "unavailable");
  assert.equal((await f.rpc(f.full, "delete_journal_record", deleteArgs)).result!.structuredContent!.error!.code, "indeterminate");
  assert.ok(f.remoteRequests.every(path => path.endsWith("/public/users/current")));
});


test("hosted migration ticket is revoked across iCloud disconnect/re-pair and a recovery ticket cannot cross authority epochs", async t => {
  const f = await hostedFixture(t);
  const old = await f.enrollment();
  f.sql.prepare("DELETE FROM icloud_sessions WHERE product=? AND subject=?").run(product.id, subject);
  f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(product.id, subject, owner);
  assert.equal((await f.post("enroll/finish", old.finish)).status, 403);
  assert.equal(f.prepareCalls(), 0);
  const current = await f.enrollment();
  assert.equal((await f.post("enroll/finish", current.finish)).status, 200);
  const recovery = await f.enrollment("owner-web-token", true);
  const oldEpoch = f.state().epoch;
  // Simulate the fenced product epoch changing before a previously issued
  // recovery proof arrives. It must be rejected before contacting Apple.
  const proofCalls = f.remoteRequests.length;
  f.sql.prepare("UPDATE icloud_hosted_authorities SET epoch=?").run("cccccccc-cccc-4ccc-8ccc-cccccccccccc");
  assert.equal((await f.post("enroll/finish", recovery.finish)).status, 403);
  assert.equal(f.remoteRequests.length, proofCalls);
  f.sql.prepare("UPDATE icloud_hosted_authorities SET epoch=?").run(oldEpoch);
  assert.equal((await f.native(current, "abort", { epoch: oldEpoch })).data.state, "cancelled");
  // Start a new epoch after the explicit abort. The old proof must never be
  // accepted into it, even for the same product/subject/Apple owner.
  f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(product.id, subject, owner);
  const fresh = await f.enrollment();
  assert.equal((await f.post("enroll/finish", fresh.finish)).status, 200);
  assert.notEqual(f.state().epoch, oldEpoch);
  assert.equal((await f.post("enroll/finish", recovery.finish)).status, 403);
});


test("the companion cannot abort or stage an active hosted authority, even if a defective product returned cancelled", async t => {
  const f = await hostedFixture(t);
  const initial = await f.enrollment();
  assert.equal((await f.post("enroll/finish", initial.finish)).status, 200);
  const epoch = f.state().epoch;
  await f.native(initial, "activate", { epoch, count: 3, digest: "a".repeat(64) });
  const abort = t.mock.method(f.service, "abort", async () => ({ ok: true, data: { ...f.state(), state: "cancelled" } }));
  assert.equal((await f.native(initial, "abort", { epoch })).status, 403);
  assert.equal(abort.mock.callCount(), 0);
  const stage = t.mock.method(f.service, "stage", async () => ({ ok: true, data: { records: [], sequence: 0 } }));
  assert.equal((await f.native(initial, "stage", { epoch, requestId: uuid, records: [{ kind: "food", id: uuid, sourceModifiedAt: 1, payload: null }] })).status, 403);
  assert.equal(stage.mock.callCount(), 0);
  t.mock.method(f.service, "authority", async () => ({ ok: true, data: { ...f.state(), state: "cancelled" } }));
  assert.equal((await f.rpc(f.full, "get_hosted_journal_status")).result!.structuredContent!.error!.code, "consent_changed");
  assert.equal(f.sql.prepare("SELECT state FROM icloud_hosted_authorities").get()!.state, "hosted");
  assert.throws(() => f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(product.id, subject, owner), /hosted authority fenced/);
});

test("hosted migration setup with no pinned iCloud session reports pairing required", async t => {
  const f = await hostedFixture(t);
  f.sql.prepare("DELETE FROM icloud_sessions WHERE product=? AND subject=?").run(product.id, subject);
  assert.equal((await f.rpc(f.full, "begin_hosted_journal_migration", { confirm: true })).result!.structuredContent!.error!.code, "reconnect_required");
});


test("signed hosted erasure requires exact active native grant and export manifest, while frozen replay never restores iCloud", async t => {
  const f = await hostedFixture(t);
  const device = await f.enrollment();
  assert.equal((await f.post("enroll/finish", device.finish)).status, 200);
  const epoch = f.state().epoch, digest = "a".repeat(64);
  const intent = { epoch, sequence: 3, count: 3, digest, confirm: true };
  assert.equal((await f.native(device, "erase", intent)).status, 403);
  assert.equal((await f.native(device, "activate", { epoch, count: 3, digest })).status, 200);
  assert.equal((await f.native(device, "erase", { ...intent, confirm: false })).status, 400);
  assert.equal((await f.native(device, "erase", { ...intent, sequence: 2 })).status, 409);
  assert.equal(f.state().state, "active");
  f.failErase();
  // A transport loss after the product commit cannot restore the old source.
  assert.equal((await f.native(device, "erase", intent)).status, 503);
  const frozen = await f.native(device, "status", {});
  assert.equal(frozen.data.state, "frozen");
  assert.equal(frozen.data.nativeAllowed, false);
  assert.equal(frozen.data.mcpAllowed, false);
  assert.equal((await f.native(device, "erase", intent)).data.state, "frozen");
  assert.equal((await f.native(device, "erase", { ...intent, digest: "b".repeat(64) })).status, 409);
  assert.equal((await f.native(device, "commit", { epoch, requestId: uuid, mutations: [{ kind: "food", id: uuid, expectedVersion: null, payload: null }] })).status, 403);
  assert.equal((await f.rpc(f.full, "get_journal_record", getArgs)).result!.structuredContent!.error!.code, "consent_changed");
  assert.equal((await f.rpc(f.full, "connect_icloud")).result!.structuredContent!.error!.code, "unsupported");
  assert.equal(f.sql.prepare("SELECT state FROM icloud_hosted_authorities").get()!.state, "hosted");
  assert.throws(() => f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(product.id, subject, owner), /hosted authority fenced/);
});


test("hosted freeze rolls back the durable fence if session deletion fails within the D1 transaction", async t => {
  const f = await hostedFixture(t);
  const old = await f.enroll();
  f.sql.exec("CREATE TRIGGER fixture_fail_session_delete BEFORE DELETE ON icloud_sessions WHEN OLD.subject='google-oauth2|fixture-owner' BEGIN SELECT RAISE(ABORT,'synthetic delete failure'); END");
  const device = await f.enrollment();
  assert.equal((await f.post("enroll/finish", device.finish)).status, 503);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_hosted_authorities").get()!.count, 0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_sessions WHERE subject=?").get(subject)!.count, 1);
  assert.equal(f.count("icloud_execution_devices"), 1);
  assert.equal(f.prepareCalls(), 0);
  assert.equal((await f.heartbeat(old)).job, null);
});

test("hosted proof expiry during Apple verification cannot freeze a session or replace a native grant", async t => {
  const f = await hostedFixture(t);
  const expired = await f.enrollment();
  f.beforeIdentityResponse(() => f.sql.exec("UPDATE icloud_hosted_tickets SET expires_at=0"));
  assert.equal((await f.post("enroll/finish", expired.finish)).status, 409);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_hosted_authorities").get()!.count, 0);
  assert.equal(f.prepareCalls(), 0);
  const current = await f.enrollment();
  assert.equal((await f.post("enroll/finish", current.finish)).status, 200);
  const candidate = await f.enrollment("owner-web-token", true);
  f.beforeIdentityResponse(() => f.sql.exec("UPDATE icloud_hosted_tickets SET expires_at=0"));
  assert.equal((await f.post("enroll/finish", candidate.finish)).status, 403);
  assert.equal(f.state().nativeRevision, 1);
  assert.equal(f.sql.prepare("SELECT pending_device_id FROM icloud_hosted_authorities").get()!.pending_device_id, null);
  assert.equal((await f.native(current, "status", {})).data.nativeAllowed, true);
});

test("hosted signed challenge is bound to one action and concurrent replay consumes exactly one request", async t => {
  const f = await hostedFixture(t);
  const device = await f.enrollment();
  assert.equal((await f.post("enroll/finish", device.finish)).status, 200);
  const epoch = f.state().epoch;
  await f.native(device, "activate", { epoch, count: 3, digest: "a".repeat(64) });
  const signed = await f.signed(device, "changes", { epoch, cursor: 0, limit: 20 });
  assert.equal((await f.post("commit", signed)).status, 403);
  const results = await Promise.all([f.post("changes", signed), f.post("changes", signed)]);
  assert.deepEqual(results.map(result => result.status).sort((a, b) => a - b), [200, 403]);
});


test("explicit signed native MCP reauthorization increments the independent consent revision and safely replays a lost acknowledgement", async t => {
  const f = await hostedFixture(t);
  const device = await f.enrollment();
  assert.equal((await f.post("enroll/finish", device.finish)).status, 200);
  const epoch = f.state().epoch, digest = "a".repeat(64);
  assert.equal((await f.native(device, "authorize-mcp", { epoch, consentRevision: 1, confirm: true })).status, 403);
  assert.equal((await f.native(device, "activate", { epoch, count: 3, digest })).status, 200);
  assert.equal((await f.rpc(f.full, "revoke_hosted_journal_access", { confirm: true })).result!.structuredContent!.item!.mcpAllowed, false);
  assert.equal(f.state().consentRevision, 2);
  const grant = { epoch, consentRevision: 2, confirm: true };
  assert.equal((await f.native(device, "authorize-mcp", { ...grant, confirm: false })).status, 400);
  assert.equal((await f.native(device, "authorize-mcp", { ...grant, consentRevision: 1 })).status, 403);
  f.env.CALORIE_HOSTED_JOURNAL_ENABLED = "0";
  assert.equal((await f.native(device, "authorize-mcp", grant)).status, 403);
  f.env.CALORIE_HOSTED_JOURNAL_ENABLED = "qualification";
  f.failAuthorize();
  assert.equal((await f.native(device, "authorize-mcp", grant)).status, 503);
  const recovered = await f.native(device, "status", {});
  assert.equal(recovered.data.mcpAllowed, true);
  assert.equal(recovered.data.consentRevision, 3);
  assert.equal((await f.native(device, "authorize-mcp", grant)).data.consentRevision, 3);
  assert.equal((await f.native(device, "authorize-mcp", { ...grant, consentRevision: 1 })).status, 403);
  assert.equal((await f.native(device, "authorize-mcp", { ...grant, consentRevision: 3 })).status, 403);
  assert.equal((await f.rpc(f.read, "get_journal_record", getArgs)).result!.structuredContent!.item!.version, "v2");
  assert.equal(f.calls.at(-1)!.consentRevision, 3);
  assert.equal((await f.rpc(f.read, "delete_journal_record", deleteArgs)).result!.structuredContent!.error!.code, "insufficient_scope");
  assert.equal((await f.native(device, "revoke", { epoch })).status, 200);
  assert.equal((await f.native(device, "authorize-mcp", grant)).status, 403);
});

test("expanded Anchor actions require exact owner group and signed compatible device capability at enqueue and delivery", async t => {
  const f = await setup(t);
  const anchor = { ...anchorProduct, origin: "https://fixture-anchor-parity.example", audience: "https://mcp.example/anchor/mcp" };
  const worker = createPrivateICloudWorker(anchor, anchorTools, { execution: { specs: anchorExecutionTools } });
  const execution = new NativeICloudExecution(anchor, f.env, anchorExecutionTools);
  f.env.ICLOUD_QUALIFICATION_GROUPS = "anchor-commands";
  f.env.ICLOUD_EXECUTION_JOBS_ENABLED = "qualification";
  f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(anchor.id, subject, owner);
  const key = await signer(), deviceId = "a".repeat(64);
  f.sql.prepare("INSERT INTO icloud_execution_devices(product,subject,apple_owner,device_id,public_key,name,created_at,last_seen_at,capabilities) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(anchor.id, subject, owner, deviceId, key.publicKey, "Verified fixture", Date.now(), Date.now(), JSON.stringify(["anchor_execute_command"]));
  const full = await f.grant("anchor.read anchor.icloud.write", subject, anchor);
  const input = { id: uuid, action: "set_checklist_number", expectedSessionID: null, confirm: true,
    args: { itemID: uuid, dayKey: "2026-12-21", number: 0, expectedVersion: "a".repeat(64) } };
  const submit = () => f.rpc(full, "tools/call", "anchor_execute_command", input, worker, anchor);
  const poll = async (capabilities: string[]) => {
    const { challenge } = await execution.challenge({ deviceId, purpose: "poll" });
    const payload = JSON.stringify({ capabilities });
    return execution.poll({ deviceId, challenge, payload, signature: await key.sign("poll", deviceId, challenge, payload, "fleet-icloud-execution-v1", anchor.id) });
  };
  assert.equal((await submit()).result!.structuredContent!.error!.code, "unavailable");
  f.env.ICLOUD_QUALIFICATION_GROUPS = "anchor-commands,anchor-command-parity";
  assert.equal((await submit()).result!.structuredContent!.error!.code, "device_unavailable");
  assert.equal(f.count("icloud_execution_jobs"), 0);
  const baseParity = ["anchor_execute_command", "anchor_get_native_records"];
  await poll(baseParity);
  const actualRead = await f.rpc(full, "tools/call", "anchor_get_native_records", { kind: "actualEntry", id: uuid }, worker, anchor);
  assert.equal(actualRead.result!.structuredContent!.error!.code, "device_unavailable");
  assert.equal(f.count("icloud_execution_jobs"), 0);
  await poll(["anchor_get_checklist"]);
  assert.equal((await submit()).result!.structuredContent!.error!.code, "device_unavailable");
  const compatible = ["anchor_execute_command", "anchor_get_checklist"];
  assert.equal((await poll(compatible)).job, null);
  const queued = (await submit()).result!.structuredContent!.item!;
  assert.equal(queued.state, "queued");
  // A downgraded native build must not receive a job queued for the newer
  // schema. The original pre-delivery rejection is terminal and retryable.
  assert.equal((await poll(["anchor_execute_command"])).job, null);
  assert.equal((await execution.getJob(subject, queued.jobId as string)).state, "rejected");
  assert.equal(f.sql.prepare("SELECT operation_key FROM icloud_execution_jobs WHERE job_id=?").get(queued.jobId as string)!.operation_key, null);
  await poll(compatible);
  const retry = (await submit()).result!.structuredContent!.item!;
  assert.notEqual(retry.jobId, queued.jobId);
  const claimed = (await poll(compatible)).job!;
  assert.equal(claimed.jobId, retry.jobId);
  assert.equal(JSON.parse(claimed.argsJSON).args.number, 0);
  assert.equal(JSON.parse(claimed.argsJSON).args.itemID, uuid.toUpperCase());
  const { challenge } = await execution.challenge({ deviceId, purpose: "complete" });
  const receipt = { id: uuid.toUpperCase(), action: input.action, status: "applied", completedAt: new Date().toISOString(),
    sessionID: null, sessionState: "idle", capturePresented: false, result: { affectedRecordIDs: [uuid], affectedRecordCount: 1 }, errorCode: null };
  const payload = JSON.stringify({ jobId: claimed.jobId, claimId: claimed.claimId, resultJSON: JSON.stringify({ state: "applied", resultJSON: JSON.stringify(receipt) }) });
  assert.deepEqual(await execution.complete({ deviceId, challenge, payload, signature: await key.sign("complete", deviceId, challenge, payload, "fleet-icloud-execution-v1", anchor.id) }), { accepted: true });
  assert.equal((await execution.getJob(subject, claimed.jobId)).state, "applied");
  assert.equal((await submit()).result!.structuredContent!.item!.jobId, retry.jobId);
  assert.deepEqual(f.remoteRequests, []);
});

test("Anchor expanded private-history projections validate exact kind, record, page, range and never reveal private fields", () => {
  const spec = anchorExecutionTools.anchor_get_native_records!;
  const version = "a".repeat(64), from = "2026-12-21T00:00:00Z", to = "2026-12-22T00:00:00Z";
  const data = { title: "Fixture", start: "2026-12-20T23:45:00Z", end: "2026-12-21T00:15:00Z", sourcePlanID: null };
  const args = spec.parse({ kind: "actualEntry", from, to, limit: 1 });
  const row = { id: uuid, version, data };
  spec.validateResult(args, { records: [row], nextOffset: 1 }, "read", null);
  assert.throws(() => spec.validateResult(args, { records: [{ ...row, data: { ...data, note: "Private" } }], nextOffset: null }, "read", null));
  assert.throws(() => spec.validateResult(args, { records: [{ ...row, data: { ...data, end: from } }], nextOffset: null }, "read", null));
  assert.throws(() => spec.validateResult(args, { records: [row], nextOffset: 3 }, "read", null));
  assert.throws(() => spec.parse({ kind: "actualEntry" }));
  assert.throws(() => spec.parse({ kind: "project", id: uuid, offset: 0 }));
  assert.throws(() => spec.parse({ kind: "preferences", from, to }));
  assert.throws(() => spec.parse({ kind: "behaviorProfile" }));
  const exact = spec.parse({ kind: "actualEntry", id: uuid });
  assert.throws(() => spec.validateResult(exact, { records: [], nextOffset: null }, "read", null));
  assert.throws(() => spec.validateResult(exact, { records: [{ ...row, id: "22222222-2222-4222-8222-222222222222" }], nextOffset: null }, "read", null));
  const checked = spec.parse({ kind: "plannerCheckIn", id: uuid });
  spec.validateResult(checked, { records: [{ id: uuid, version, data: { title: "Fixture", plannedStart: from, outcome: "Blocked" } }], nextOffset: null }, "read", null);
  assert.throws(() => spec.validateResult(checked, { records: [{ id: uuid, version, data: { title: "Fixture", plannedStart: from, outcome: "Blocked", reason: "Private" } }], nextOffset: null }, "read", null));
});

test("Anchor checklist, three-things, and day-confirmation receipts are typed and scoped to exact day without private text or baseline", () => {
  const day = "2026-12-21", version = "a".repeat(64);
  const checklist = anchorExecutionTools.anchor_get_checklist!;
  const item = { id: uuid, title: "Fixture", kind: "number", isArchived: false, number: 0, checked: null };
  checklist.validateResult({ day }, { day, version, items: [item], nextOffset: 1 }, "read", null);
  assert.throws(() => checklist.validateResult({ day }, { day, version, items: [{ ...item, kind: "text" }], nextOffset: null }, "read", null));
  assert.throws(() => checklist.validateResult({ day }, { day, version, items: [{ ...item, note: "Private" }], nextOffset: null }, "read", null));
  const three = anchorExecutionTools.anchor_get_three_things!;
  const thing = { slot: 0, id: uuid, title: "Fixture", isDone: false };
  three.validateResult({ day }, { day, version, things: [thing] }, "read", null);
  assert.throws(() => three.validateResult({ day }, { day, version, things: [thing, { ...thing, id: "22222222-2222-4222-8222-222222222222" }] }, "read", null));
  const planner = anchorExecutionTools.anchor_get_planner_day!;
  const args = { day, timeZone: "Asia/Kolkata" };
  const result = { ...args, kind: "confirmation", confirmation: null, version };
  planner.validateResult(args, result, "read", null);
  assert.throws(() => planner.validateResult(args, { ...result, baseline: "Private" }, "read", null));
  const command = anchorExecutionTools.anchor_execute_command!;
  const number = { id: uuid, action: "set_checklist_number", expectedSessionID: null, confirm: true, args: {
    itemID: uuid, dayKey: day, number: null, expectedVersion: version,
  } };
  assert.equal((command.parse(number) as { args: { number: null } }).args.number, null);
  const { number: _number, ...missing } = number.args;
  assert.throws(() => command.parse({ ...number, args: missing }));
  assert.throws(() => command.parse({ ...number, args: { ...number.args, text: "Private" } }));
  assert.throws(() => command.parse({ ...number, args: { ...number.args, itemID: "not-a-valid-uuid" } }));
  assert.throws(() => command.parse({ ...number, args: { ...number.args, expectedVersion: "not-a-version" } }));
});


test("Anchor analysis receipt validates exact range, safe metric and typed aggregates without keyword or note fields", () => {
  const analytics = anchorExecutionTools.anchor_get_native_analytics!;
  const args = { from: "2026-12-21T00:00:00Z", to: "2026-12-22T00:00:00Z", timeZone: "Asia/Kolkata", metric: "project", limit: 1 };
  const row = { label: "Fixture", sessionCount: 2, focusedSeconds: 63.5, completedCount: 1, distractionCount: 0 };
  const { limit: _limit, ...scope } = args;
  const result = { ...scope, rows: [row], nextOffset: 1 };
  analytics.validateResult(args, result, "read", null);
  assert.throws(() => analytics.validateResult(args, { ...result, rows: [{ ...row, keyword: "Private" }] }, "read", null));
  assert.throws(() => analytics.validateResult(args, { ...result, rows: [{ ...row, note: "Private" }] }, "read", null));
  const { focusedSeconds: _focusedSeconds, ...missing } = row;
  assert.throws(() => analytics.validateResult(args, { ...result, rows: [missing] }, "read", null));
  assert.throws(() => analytics.validateResult(args, { ...result, metric: "tag" }, "read", null));
  assert.throws(() => analytics.validateResult(args, { ...result, from: "2026-12-20T00:00:00Z" }, "read", null));
  assert.throws(() => analytics.parse({ ...args, metric: "keyword" }));
  assert.throws(() => analytics.parse({ ...args, to: "2028-01-01T00:00:00Z" }));
  const machine = { ...args, metric: "machinePresence" };
  analytics.validateResult(machine, { ...scope, metric: "machinePresence", rows: [{ activeSeconds: 0, trackedSeconds: 0, untrackedSeconds: 0, trackedRate: 0 }], nextOffset: null }, "read", null);
});


test("Anchor native parity gateway marker adds only extra scoped readers after existing execution job activation", () => {
  const route = HOSTED_ROUTES["/anchor/mcp"]!;
  const base = ["anchor-icloud-read", "anchor", "anchor-icloud", "anchor-icloud-commands", "anchor-icloud-execution", "anchor-icloud-execution-jobs"];
  const extra = ["anchor_get_native_records", "anchor_get_three_things", "anchor_get_checklist", "anchor_get_planner_day", "anchor_get_native_analytics"];
  for (const name of extra) assert.equal(routeForActivation(route, base).toolScopes?.[name], undefined);
  const qualified = routeForActivation(route, [...base, "anchor-icloud-native-parity"]);
  for (const name of extra) assert.deepEqual(qualified.toolScopes?.[name], ["anchor.read"]);
  assert.deepEqual(qualified.toolScopes?.anchor_execute_command, ["anchor.read", "anchor.icloud.write"]);
  assert.deepEqual(qualified.toolScopes?.anchor_queue_command, ["anchor.read", "anchor.icloud.write"]);
  const readOnly = routeForActivation(route, [...base.filter(value => value !== "anchor"), "anchor-icloud-native-parity"]);
  for (const name of extra) assert.deepEqual(readOnly.toolScopes?.[name], ["anchor.read"]);
  assert.equal(readOnly.toolScopes?.anchor_execute_command, undefined);
  assert.equal(readOnly.toolScopes?.anchor_queue_command, undefined);
  const noJobs = routeForActivation(route, [...base.filter(value => value !== "anchor-icloud-execution-jobs"), "anchor-icloud-native-parity"]);
  for (const name of extra) assert.equal(noJobs.toolScopes?.[name], undefined);
});


test("Calorie hosted-only daily context and routine check-in never use direct or relay authority", async t => {
  const f=await hostedFixture(t);
  const day={date:"2026-12-23",requestId:"AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA",confirm:true};
  const daily={...day,weightKilograms:null,note:" ",cycle:{enabled:false}};
  const routine={...day,routineId:"BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB",completed:false};
  const worker=createPrivateICloudWorker(product,calorieTools,{hostedJournal:true,execution:{specs:tools,automatic:true}});
  const beforeList=await f.actualRpc(f.full,"tools/list",undefined,undefined,worker);
  assert.ok(!beforeList.result?.tools?.some(tool=>["set_daily_context","set_routine_check_in"].includes(tool.name)));
  assert.equal(Object.hasOwn(calorieExecutionTools,"set_daily_context"),false);
  assert.equal(Object.hasOwn(calorieExecutionTools,"set_routine_check_in"),false);
  const before=await f.rpc(f.full,"set_daily_context",daily);
  assert.ok(before.error);
  assert.equal(f.calls.length,0);
  const device=await f.enrollment();
  assert.equal((await f.post("enroll/finish",device.finish)).status,200);
  await f.native(device,"activate",{epoch:f.state().epoch,count:3,digest:"a".repeat(64)});
  const inputCalls:unknown[]=[];
  let mismatch=false;
  let returnedDate:string|undefined="2026-12-23T08:00:00Z";
  t.mock.method(f.service,"tool",async (_principal:HostedPrincipal,input:Parameters<CalorieHostedJournalService["tool"]>[1])=>{
    inputCalls.push(input.args);
    if(input.tool==="set_daily_context") {
      const args=input.args as {requestId:string;timezone:string;weightKilograms:number|null};
      return {ok:true,state:"applied",data:{date:"2026-12-23",timezone:args.timezone,weight:mismatch||args.weightKilograms!==null?
      {kind:"weightEntry",id:args.requestId,version:uuid,modifiedAt:100,data:{kilograms:args.weightKilograms??4,...(returnedDate?{date:returnedDate}:{})}}:null,note:null,cycle:{kind:"cycleContext",id:"00000000-0000-0000-0000-0000000000a2",version:uuid,modifiedAt:100,
      data:{enabled:false,latestPeriodStart:(input.args as {cycle:{latestPeriodStart?:string}}).cycle.latestPeriodStart?
        "2026-11-01T00:00:00Z":null,typicalCycleDays:null}}}};
    }
    assert.equal(input.tool,"set_routine_check_in");
    const args=input.args as {timezone:string;completed:boolean};
    const routineId=routine.routineId.toLowerCase();
    return {ok:true,state:"applied",data:{date:"2026-12-23",timezone:args.timezone,routineId,completed:args.completed,checkIn:args.completed?
      {kind:"checkIn",id:uuid,version:uuid,modifiedAt:100,data:{routineID:routineId,...(returnedDate?{date:returnedDate}:{})}}:null}};
  });
  assert.equal((await f.rpc(f.read,"set_daily_context",daily)).result!.structuredContent!.error!.code,"insufficient_scope");
  assert.equal((await f.rpc(f.full,"set_daily_context",{...daily,confirm:false})).result!.structuredContent!.error!.code,"invalid_input");
  assert.equal(inputCalls.length,0);
  assert.equal((await f.rpc(f.full,"set_daily_context",daily)).result!.isError,false);
  assert.deepEqual(inputCalls[0],{...daily,requestId:day.requestId.toLowerCase(),timezone:"UTC"});
  assert.equal((await f.rpc(f.full,"set_routine_check_in",routine)).result!.isError,false);
  assert.deepEqual(inputCalls[1],{...routine,requestId:day.requestId.toLowerCase(),routineId:routine.routineId.toLowerCase(),timezone:"UTC"});
  const fractional={...daily,requestId:crypto.randomUUID(),cycle:{enabled:false,latestPeriodStart:"2026-11-01T05:30:00.123+05:30"}};
  assert.equal((await f.rpc(f.full,"set_daily_context",fractional)).result!.isError,false);
  const weight={...daily,requestId:crypto.randomUUID(),weightKilograms:4,timezone:"America/Los_Angeles"};
  const completion={...routine,requestId:crypto.randomUUID(),completed:true,timezone:"America/Los_Angeles"};
  assert.equal((await f.rpc(f.full,"set_daily_context",weight)).result!.isError,false);
  assert.equal((await f.rpc(f.full,"set_routine_check_in",completion)).result!.isError,false);
  for(const date of [undefined,"2026-12-23T07:59:59Z"]) {
    returnedDate=date;
    assert.equal((await f.rpc(f.full,"set_daily_context",weight)).result!.structuredContent!.error!.code,"indeterminate");
    assert.equal((await f.rpc(f.full,"set_routine_check_in",completion)).result!.structuredContent!.error!.code,"indeterminate");
  }
  mismatch=true;
  assert.equal((await f.rpc(f.full,"set_daily_context",daily)).result!.structuredContent!.error!.code,"indeterminate");
  assert.ok(f.remoteRequests.every(path=>path.endsWith("/public/users/current")));
  assert.equal(f.count("icloud_execution_jobs"),0);
  const base=HOSTED_ROUTES["/calorie/mcp"]!;
  assert.equal(routeForActivation(base,["calorie"]).toolScopes?.set_daily_context,undefined);
  assert.equal(routeForActivation(base,["calorie","calorie-icloud-execution","calorie-icloud-execution-jobs"]).toolScopes?.set_routine_check_in,undefined);
  const activated=routeForActivation(base,["calorie","calorie-hosted-journal"]);
  assert.deepEqual(activated.toolScopes?.set_daily_context,["calorie.read","calorie.write"]);
  assert.deepEqual(activated.toolScopes?.set_routine_check_in,["calorie.read","calorie.write"]);
});

test("Anchor hosted replicas share one fenced journal and semantic actions use the current verified device grant", async t => {
  const f = await setup(t);
  const selected = {...anchorProduct,container:product.container,origin:product.origin};
  f.env.ICLOUD_EXECUTION_IDENTITY_ENDPOINT="current";
  f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(selected.id,subject,owner);
  const state:HostedAuthority={epoch:uuid,state:"staging",nativeRevision:1,consentRevision:1,sequence:0,nativeAllowed:true,mcpAllowed:false};
  const members=new Set<string>(), receipts=new Map<string,object>();
  let unsafeRecord=false,duplicatePayload=false,wrongHistoryReceipt=false;
  let stageCalls=0,rawCommitCalls=0,quarterWrites=0,attributionCalls=0;
  let lastRawCommit:unknown, omitStageReceiptPayload=false;
  const watchCursor="22222222-2222-4222-8222-222222222222",watchTimestamp="2027-03-08T08:00:00Z";
  const watchGoalRecord={kind:"goal",id:uuid,version:uuid,modifiedAt:100,payload:JSON.stringify({title:"Synthetic Watch goal",createdAt:watchTimestamp,archivedAt:null,tintIndex:1,symbolName:"book",themeRaw:"learning"})};
  const idleWatchTimer={logicalTimer:true,deviceEffectsConfirmed:false,timer:{kind:"timerState",id:"active",version:uuid,modifiedAt:100,
    payload:JSON.stringify({activeSessionID:null,planBlockID:null,capturePending:false})},session:null,elapsedSeconds:0,deadline:null};
  const runningWatchTimer={...idleWatchTimer,timer:{...idleWatchTimer.timer,payload:JSON.stringify({activeSessionID:uuid,planBlockID:null,capturePending:false})},
    session:{kind:"focusSession",id:uuid,version:uuid,modifiedAt:100,payload:JSON.stringify({startedAt:watchTimestamp,endedAt:null,plannedSeconds:600,bankedSeconds:30,
      runningSince:watchTimestamp,stateRaw:"running",endReasonRaw:null,pausedAt:null,intent:"Synthetic Watch focus",computerActiveSeconds:0,computerAwaySeconds:0,goalID:null,projectID:null,tagIDStrings:[]})},
    elapsedSeconds:120,deadline:Date.parse(watchTimestamp)+570_000};
  let watchTimerReply:unknown=idleWatchTimer,watchGoalsReply:unknown={records:[watchGoalRecord],nextAfterID:watchCursor,sequence:0};
  let watchTimerCalls=0,watchGoalCalls=0;
  const quarterGoal={quarter:"2027Q1",pillarID:"learning",name:null,outcome:"Synthetic outcome",commitment:"Synthetic commitment",generation:uuid};
  const quarterRecord={kind:"quarterGoal",id:"2027Q1/learning",version:uuid,modifiedAt:100,payload:JSON.stringify(quarterGoal)};
  const historicalActual={title:"Recorded work",start:"2027-03-08T08:00:00Z",end:"2027-03-08T08:10:00Z",sourcePlanID:uuid,sourceSessionID:crypto.randomUUID(),privateDeletionProtected:false};
  const actualRecord={kind:"actualEntry",id:uuid,version:uuid,modifiedAt:100,payload:JSON.stringify(historicalActual)};
  const week={quarter:"2027Q1",weekStart:"2027-03-08",timeZone:"UTC"};
  const review={...week,from:"2027-03-08T00:00:00Z",to:"2027-03-14T12:00:00Z",asOf:"2027-03-14T12:00:00Z",basisVersion:"a".repeat(64),sequence:0,
    totals:{recordedSeconds:40,goalSeconds:10,unrelatedSeconds:0,reviewSeconds:0,missingSeconds:20,staleSeconds:10},
    rows:[{pillarID:"learning",goalGeneration:uuid,recordedSeconds:10,linkedItemCount:0,completedItemCount:0}],nextOffset:null};
  const activity={sourceKind:"actualEntry",sourceID:uuid,sourceVersion:uuid,basisVersion:"a".repeat(64),link:"goal",pillarID:"learning",goalGeneration:uuid,derivedAt:"2027-03-14T12:00:00Z"};
  const attributionAction={quarter:"2027Q1",action:"set_quarter_activity_attributions",requestId:uuid,confirm:true,items:[{...activity,expectedVersion:null}]};
  let semanticCalls=0, preserveCalls=0, failAdd=false, failErase=false, failLegacy=false, legacyCommitted=false, erased:object|undefined, lastGrant:object|undefined, forwardedBearer:string|undefined;
  const reservations=new Set<string>(),discardedReservations=new Set<string>();
  const legacy={
    async reserve(input:{authorization:string;intentId:string;subjectFingerprint:string}) {
      assert.equal(input.authorization,`Bearer ${bearer}`);
      assert.equal(input.subjectFingerprint,await digest(subject));
      if(discardedReservations.has(input.intentId))return {ok:false,error:{code:"conflict"}};
      reservations.add(input.intentId);
      return {ok:true,data:{intentId:input.intentId}};
    },
    async commit(input:{intentId:string;subjectFingerprint:string}) {
      assert.ok(reservations.has(input.intentId));assert.equal(input.subjectFingerprint,await digest(subject));
      assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_sessions WHERE product='anchor'").get()?.count,0);
      if(failLegacy){failLegacy=false;return {ok:false,error:{code:"unavailable"}};}
      legacyCommitted=true;return {ok:true,data:{fenced:true}};
    },
    async abort(){legacyCommitted=false;return {ok:true,data:{released:true}};},
    async discard(input:{intentId:string;subjectFingerprint:string}) {
      assert.equal(input.subjectFingerprint,await digest(subject));
      assert.equal(legacyCommitted,false);
      reservations.delete(input.intentId);discardedReservations.add(input.intentId);
      return {ok:true,data:{discarded:true}};
    },
  };
  const ok=(data:unknown)=>({ok:true,data});
  const rejected=(code:string)=>({ok:false,error:{code,message:"synthetic"}});
  const deviceStatus=(deviceId?:string)=>({...state,nativeAllowed:deviceId?members.has(deviceId):members.size>0});
  const calendarStatus={isPublisher:true,publisherRevision:crypto.randomUUID(),mappingFingerprint:"d".repeat(64),calendarBlockCount:0,calendarBlockDigest:"c".repeat(64)};
  let calendarCalls=0, calendarReply:unknown=calendarStatus;
  const service={
    async prepare(principal:HostedPrincipal,input:{migrationId:string;deviceId:string}) {
      assert.equal(principal.subject,subject);
      assert.equal(principal.appleOwnerFingerprint,await digest(owner));
      assert.equal(input.migrationId,input.deviceId);
      assert.equal(legacyCommitted,true);
      if(!members.has(input.deviceId)) {members.add(input.deviceId);state.nativeRevision++;}
      return ok(deviceStatus(input.deviceId));
    },
    async authority(_principal:HostedPrincipal,input:{deviceId?:string}) {return ok(deviceStatus(input.deviceId));},
    async changeReplica(_principal:HostedPrincipal,input:{operation:"add"|"replace"|"revoke";deviceId:string;requestId:string;expectedNativeRevision:number;replacedDeviceId?:string}) {
      const prior=receipts.get(input.requestId);if(prior)return ok(prior);
      if(input.expectedNativeRevision!==state.nativeRevision)return rejected("conflict");
      if(input.operation==="revoke")members.delete(input.deviceId);else members.add(input.deviceId);
      if(input.replacedDeviceId)members.delete(input.replacedDeviceId);
      const result={operation:input.operation,deviceId:input.deviceId,replacedDeviceId:input.replacedDeviceId??null,nativeRevision:++state.nativeRevision};
      receipts.set(input.requestId,result);
      if(failAdd){failAdd=false;throw Error("lost response");}
      return ok(result);
    },
    async stage(_principal:HostedPrincipal,input:{grant:{deviceId:string;nativeRevision:number};records:{kind:string;id:string;payload:string|null;sourceModifiedAt:number}[]}) {
      assert.ok(members.has(input.grant.deviceId));assert.equal(input.grant.nativeRevision,state.nativeRevision);
      stageCalls++;assert.equal(input.records.length,1);
      return ok({records:input.records.map(row=>({kind:row.kind,id:row.id,...(omitStageReceiptPayload?{}:{payload:row.payload}),version:uuid,modifiedAt:row.sourceModifiedAt})),sequence:state.sequence});
    },
    async nativeCommit(_principal:HostedPrincipal,input:{mutations:unknown[]}){rawCommitCalls++;lastRawCommit=input.mutations;return ok({records:[],sequence:state.sequence});},
    async activate(_principal:HostedPrincipal,input:{grant:{deviceId:string;nativeRevision:number}}) {
      assert.ok(members.has(input.grant.deviceId));assert.equal(input.grant.nativeRevision,state.nativeRevision);
      state.state="active";state.mcpAllowed=true;return ok({...state});
    },
    async tool(_principal:HostedPrincipal,input:{authorization:string;name:string;arguments:object}) {
      forwardedBearer=input.authorization;
      if(input.name==="anchor_hosted_get_quarter_goal_review")return ok(review);
      if(input.name==="anchor_hosted_execute") {
        const args=input.arguments as {action:string};
        if(args.action==="delete_schedule_occurrence")return ok({state:"applied",records:[
          {kind:"planBlock",id:uuid,version:uuid,modifiedAt:100,payload:null},
          {kind:"planRemoval",id:uuid,version:uuid,modifiedAt:100,payload:JSON.stringify({blockID:uuid})},
          wrongHistoryReceipt?{...actualRecord,payload:JSON.stringify({...historicalActual,sourcePlanID:crypto.randomUUID()})}:actualRecord],sequence:state.sequence});
        assert.equal(args.action,"save_quarter_goal");quarterWrites++;
        return ok({state:"applied",records:[quarterRecord],sequence:state.sequence});
      }
      if(input.name==="anchor_hosted_get_analytics")return ok({metric:"hour",from:"2026-12-22T00:00:00Z",to:"2026-12-23T00:00:00Z",timeZone:"UTC",
        rows:[{hour:10,focusedSeconds:25,distractionCount:0}],nextOffset:null});
      assert.equal(input.name,"anchor_hosted_get_record");
      const safeTag={name:"safe tag",createdAt:"2026-12-23T00:00:00Z",archivedAt:null,tintIndex:1};
      const record=unsafeRecord||duplicatePayload?{kind:"savedTag",id:uuid,version:uuid,modifiedAt:100,
        payload:duplicatePayload?'{"name":"hidden value",'+JSON.stringify(safeTag).slice(1):JSON.stringify({...safeTag,privateNote:"must not pass"})}:null;
      return ok({record,tombstoneVersion:null,sequence:state.sequence});
    },
    async revokeReplicaMcp(principal:HostedPrincipal,input:{authorization:string;deviceId:string;epoch:string;requestId:string;expectedNativeRevision:number}) {
      assert.equal(input.authorization,`Bearer ${bearer}`);
      const {authorization,...change}=input;
      return service.changeReplica(principal,{...change,operation:"revoke"});
    },
    async erase(_principal:HostedPrincipal,input:{grant:{deviceId:string;nativeRevision:number};epoch:string;sequence:number;count:number;digest:string;confirm:boolean}) {
      if (state.state==="frozen") {
        assert.deepEqual(input,erased);
        return ok({...state,nativeAllowed:false});
      }
      assert.ok(members.has(input.grant.deviceId));assert.equal(input.grant.nativeRevision,state.nativeRevision);assert.equal(input.confirm,true);
      erased=input;members.clear();state.state="frozen";state.nativeAllowed=false;state.mcpAllowed=false;state.nativeRevision++;
      if(failErase){failErase=false;throw Error("lost erase response");}
      return ok({...state});
    },
    async nativeSemantic(_principal:HostedPrincipal,input:{grant:{deviceId:string;nativeRevision:number};name:string;arguments:object}) {
      assert.ok(members.has(input.grant.deviceId));assert.equal(input.grant.nativeRevision,state.nativeRevision);
      if(input.name.startsWith("anchor_hosted_calendar_")) {calendarCalls++;return ok(calendarReply);}
      if(input.name==="anchor_hosted_timer_status") {
        assert.deepEqual(input.arguments,{});watchTimerCalls++;return ok(watchTimerReply);
      }
      if(input.name==="anchor_hosted_list_records") {
        assert.equal((input.arguments as {kind:string}).kind,"goal");watchGoalCalls++;return ok(watchGoalsReply);
      }
      if(input.name==="anchor_hosted_get_quarter_goal_review")return ok(review);
      if(input.name==="anchor_hosted_get_planner_day")return ok({day:"2026-12-23",timeZone:"UTC",kind:"confirmation",confirmation:null,baselineHash:"c".repeat(64),version:"a".repeat(64),sequence:state.sequence});
      if(input.name==="anchor_hosted_execute") {
        if((input.arguments as {action?:string}).action==="set_quarter_activity_attributions") {
          attributionCalls++;assert.deepEqual(input.arguments,attributionAction);
          return ok({state:"applied",records:[{kind:"quarterActivityAttribution",id:`actualEntry/${uuid}`,version:uuid,modifiedAt:100,payload:JSON.stringify(activity)}],sequence:state.sequence});
        }
        assert.equal((input.arguments as {preservePrivate?:boolean}).preservePrivate,true);
        preserveCalls++;return ok({state:"applied",records:[],sequence:state.sequence});
      }
      assert.equal(input.name,"anchor_hosted_timer_command");
      lastGrant=input.grant;semanticCalls++;
      return ok({state:"applied",records:[],sequence:state.sequence,logicalTimer:true,deviceEffectsConfirmed:false});
    },
  } as unknown as AnchorHostedJournalService;
  const env=Object.assign(f.env,{ANCHOR_HOSTED_JOURNAL_ENABLED:"qualification",ANCHOR_HOSTED_JOURNAL:service,ANCHOR_LEGACY_FENCE:legacy});
  const hosted=new AnchorHostedJournal(selected,env);
  const worker=createPrivateICloudWorker(selected,anchorTools,{hostedJournal:"anchor"});
  const bearer=await f.grant("anchor.read anchor.icloud.write",subject,selected);
  const readBearer=await f.grant("anchor.read",subject,selected);
  const before=await f.rpc(bearer,"tools/list",undefined,undefined,worker,selected);
  assert.ok(before.result?.tools?.some(tool=>tool.name==="begin_hosted_journal_migration"));
  assert.ok(!before.result?.tools?.some(tool=>tool.name==="anchor_hosted_get_record"));
  assert.ok(!before.result?.tools?.some(tool=>tool.name==="anchor_hosted_get_quarter_goal_review"));
  const wrongBearer=await f.grant("anchor.read anchor.icloud.write",otherSubject,selected);
  const other=await f.rpc(wrongBearer,"tools/list",undefined,undefined,worker,selected);
  assert.ok(!other.result?.tools?.some(tool=>tool.name==="begin_hosted_journal_migration"));
  async function assertUnreserved(ticket:string) {
    const row=f.sql.prepare("SELECT device_id,public_key,challenge FROM icloud_hosted_replica_tickets WHERE product='anchor' AND ticket_hash=?").get(await digest(ticket));
    assert.ok(row);assert.equal(row.device_id,null);assert.equal(row.public_key,null);assert.equal(row.challenge,null);
  }
  async function prepare(operation:"migration"|"add"|"replace"="migration",replacedDeviceId?:string,webToken="owner-web-token",activeReplicaOnly=false) {
    const signerKey=await signer(), ticket=(await hosted.begin(subject,operation,replacedDeviceId,`Bearer ${bearer}`)).ticket;
    const input={ticket,publicKey:signerKey.publicKey,...(activeReplicaOnly?{activeReplicaOnly:true as const}:{})};
    if(operation==="migration"&&webToken==="other-web-token") {
      await assert.rejects(hosted.request("/icloud/hosted/enroll/start",{...input,activeReplicaOnly:true}),err("invalid_enrollment"));
      await assert.rejects(hosted.request("/icloud/hosted/enroll/start",{...input,activeReplicaOnly:false}));
      await assertUnreserved(ticket);
    }
    if(operation==="add"&&activeReplicaOnly) {
      const currentEpoch=state.epoch;
      try {
        state.epoch=crypto.randomUUID();
        await assert.rejects(hosted.request("/icloud/hosted/enroll/start",input),err("consent_changed"));
        await assertUnreserved(ticket);
      } finally { state.epoch=currentEpoch; }
    }
    const start=await hosted.request("/icloud/hosted/enroll/start",input) as Awaited<ReturnType<typeof hosted.start>>;
    if(activeReplicaOnly) {
      const retry=await hosted.request("/icloud/hosted/enroll/start",input) as Awaited<ReturnType<typeof hosted.start>>;
      assert.equal(retry.deviceId,start.deviceId);assert.equal(retry.challenge,start.challenge);
    }
    assert.equal(start.appleOwnerFingerprint,await digest(owner));
    const finish={ticket,deviceId:start.deviceId,challenge:start.challenge,webToken,
      signature:await signerKey.sign("enroll",start.deviceId,start.challenge,webToken,"fleet-icloud-hosted-v1","anchor")};
    return {start,finish,signerKey};
  }
  async function signed(device:Awaited<ReturnType<typeof prepare>>,purpose:"status"|"stage"|"activate"|"commit"|"semantic"|"revoke"|"erase",args:object) {
    const deviceId=device.start.deviceId,{challenge}=await hosted.challenge({deviceId,purpose}),payload=JSON.stringify(args);
    return {deviceId,challenge,payload,signature:await device.signerKey.sign(purpose,deviceId,challenge,payload,"fleet-icloud-hosted-v1","anchor")};
  }
  const bad=await prepare("migration",undefined,"other-web-token");
  await assert.rejects(hosted.finish(bad.finish),err("account_mismatch"));
  assert.equal(await hosted.forSubject(subject),null);
  const blocked=await prepare();
  f.sql.prepare("UPDATE icloud_sessions SET lease_id=? WHERE product=? AND subject=?").run("busy",selected.id,subject);
  await assert.rejects(hosted.finish(blocked.finish),err("busy"));
  assert.equal(await hosted.forSubject(subject),null);
  f.sql.prepare("UPDATE icloud_sessions SET lease_id=NULL WHERE product=? AND subject=?").run(selected.id,subject);
  // A D1 batch which reports zero deletion without throwing still must not
  // leave a usable fence beside the previous writer.
  const ignored=await prepare();
  f.sql.exec("CREATE TRIGGER fixture_anchor_ignore_session_delete BEFORE DELETE ON icloud_sessions WHEN OLD.product='anchor' BEGIN SELECT RAISE(IGNORE); END");
  await assert.rejects(hosted.finish(ignored.finish));
  assert.equal(await hosted.forSubject(subject),null);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_hosted_replica_keys WHERE product='anchor'").get()?.count,0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_sessions WHERE product='anchor'").get()?.count,1);
  f.sql.exec("DROP TRIGGER fixture_anchor_ignore_session_delete");
  const expired=await prepare();
  f.sql.prepare("UPDATE icloud_hosted_replica_tickets SET expires_at=0 WHERE product='anchor'").run();
  assert.ok(reservations.has(await digest(expired.finish.ticket)));
  await hosted.cleanup();
  assert.equal(reservations.size,0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_hosted_replica_discarded WHERE product='anchor'").get()?.count,0);
  const first=await prepare();
  failLegacy=true;
  await assert.rejects(hosted.finish(first.finish),err("unavailable"));
  assert.equal(legacyCommitted,false);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_sessions WHERE product='anchor'").get()?.count,0);
  assert.equal((await hosted.native("status",await signed(first,"status",{})) as HostedAuthority).state,"staging");
  assert.equal(legacyCommitted,true);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_hosted_replica_discarded WHERE product='anchor'").get()?.count,0);
  await assert.rejects(hosted.begin(subject,"add"),err("busy"));
  // An elected recovery ticket during staging must remain unclaimed by a
  // Watch, even if the sole previous replica has been revoked.
  members.delete(first.start.deviceId);
  const stagingRecovery=(await hosted.begin(subject,"add")).ticket,watchKey=await signer();
  await assert.rejects(hosted.request("/icloud/hosted/enroll/start",{ticket:stagingRecovery,publicKey:watchKey.publicKey,activeReplicaOnly:true}),err("consent_changed"));
  await assertUnreserved(stagingRecovery);
  members.add(first.start.deviceId);
  const stagingRead=await signed(first,"semantic",{epoch:uuid,name:"anchor_hosted_timer_status",arguments:{}});
  await assert.rejects(hosted.native("semantic",stagingRead),err("consent_changed"));assert.equal(watchTimerCalls,0);
  assert.equal(f.sql.prepare("SELECT COUNT(*) AS count FROM icloud_sessions WHERE product='anchor'").get()?.count,0);
  assert.throws(()=>f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(selected.id,subject,owner));
  assert.throws(()=>f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(selected.id,otherSubject,owner));
  const stage={epoch:uuid,requestId:uuid,records:[{kind:quarterRecord.kind,id:quarterRecord.id,payload:quarterRecord.payload,sourceModifiedAt:100}]};
  const invalidStage={...stage,records:[{...stage.records[0]!,payload:JSON.stringify({...quarterGoal,privateRule:"hidden"})}]};
  await assert.rejects(hosted.native("stage",await signed(first,"stage",invalidStage)));
  const duplicateStage={...stage,records:[{...stage.records[0]!,payload:'{"outcome":"hidden duplicate",'+quarterRecord.payload.slice(1)}]};
  await assert.rejects(hosted.native("stage",await signed(first,"stage",duplicateStage)));
  const attributionStage={...stage,requestId:crypto.randomUUID(),records:[{kind:"quarterActivityAttribution",id:`actualEntry/${uuid}`,
    payload:JSON.stringify(activity),sourceModifiedAt:101}]};
  await assert.rejects(hosted.native("stage",await signed(first,"stage",attributionStage)));
  const actualStage={...stage,requestId:crypto.randomUUID(),records:[{kind:actualRecord.kind,id:actualRecord.id,payload:actualRecord.payload,sourceModifiedAt:100}]};
  const leakedActual=JSON.stringify({...historicalActual,privateNote:"hidden"});
  const duplicateActual='{"sourceSessionID":"hidden",'+actualRecord.payload.slice(1);
  for(const payload of [leakedActual,duplicateActual,JSON.stringify({...historicalActual,sourceSessionID:null}),
    JSON.stringify({...historicalActual,sourceSessionID:"11111111-1111-0111-1111-111111111111"}),
    JSON.stringify({...historicalActual,sourcePlanID:crypto.randomUUID()})]) {
    await assert.rejects(hosted.native("stage",await signed(first,"stage",{...actualStage,records:[{...actualStage.records[0]!,payload}]})));
  }
  const priorityPayload={day:week.weekStart,slot:0,thingID:uuid,title:"Synthetic priority",isDone:false};
  const duplicatePriority='{"isDone":true,'+JSON.stringify(priorityPayload).slice(1);
  const priorityKey={kind:"threeThing",id:`${week.weekStart}/0`};
  await assert.rejects(hosted.native("stage",await signed(first,"stage",{...actualStage,records:[{...priorityKey,payload:duplicatePriority,sourceModifiedAt:100}]})));
  assert.equal(stageCalls,0);
  await hosted.native("stage",await signed(first,"stage",actualStage));
  await hosted.native("stage",await signed(first,"stage",stage));
  await hosted.native("stage",await signed(first,"stage",{...attributionStage,records:[{...attributionStage.records[0]!,payload:JSON.stringify({...activity,sourceVersion:null,basisVersion:null})}]}));
  const omittedStage={epoch:uuid,requestId:crypto.randomUUID(),records:[{kind:"actualEntry",id:uuid,sourceModifiedAt:102}]};
  const signedOmittedStage=await signed(first,"stage",omittedStage);
  await assert.rejects(hosted.native("stage",{...signedOmittedStage,payload:JSON.stringify({...omittedStage,records:[{...omittedStage.records[0]!,payload:null}]})}),err("invalid_device"));
  const stagedTombstone=await hosted.native("stage",signedOmittedStage) as {records:{payload:string|null}[]};
  assert.equal(stagedTombstone.records[0]!.payload,null);
  await assert.rejects(hosted.native("stage",await signed(first,"stage",{...omittedStage,records:[{...omittedStage.records[0]!,kind:"unapprovedPrivateKind"}]})));
  await assert.rejects(hosted.native("stage",await signed(first,"stage",{...omittedStage,records:[{kind:"quarterGoal",id:"invalid-private-key",sourceModifiedAt:102}]})));
  assert.equal(stageCalls,4);
  omitStageReceiptPayload=true;
  await assert.rejects(hosted.native("stage",await signed(first,"stage",{...omittedStage,requestId:crypto.randomUUID()})),err("unavailable"));
  omitStageReceiptPayload=false;
  const activation=await signed(first,"activate",{epoch:uuid,count:1,digest:"a".repeat(64)});
  assert.equal((await hosted.native("activate",activation) as HostedAuthority).state,"active");
  await assert.rejects(hosted.native("activate",activation),err("invalid_device"));
  const second=await prepare("add",undefined,"owner-web-token",true);
  failAdd=true;
  await assert.rejects(hosted.finish(second.finish),/lost response/u);
  // The original pending key and signed status recover the committed grant.
  assert.equal((await hosted.native("status",await signed(second,"status",{})) as HostedAuthority).nativeAllowed,true);
  assert.equal((await hosted.native("status",await signed(first,"status",{})) as HostedAuthority).nativeAllowed,true);
  const calendarQuery={epoch:uuid,name:"anchor_hosted_calendar_status",arguments:{}};
  const signedCalendar=await signed(first,"semantic",calendarQuery);
  assert.deepEqual(await hosted.native("semantic",signedCalendar),calendarStatus);
  await assert.rejects(hosted.native("semantic",signedCalendar),err("invalid_device"));
  await assert.rejects(hosted.native("semantic",await signed(first,"semantic",{...calendarQuery,arguments:{providerID:"private"}})));
  assert.equal(calendarCalls,1);
  const calendarClaim={epoch:uuid,name:"anchor_hosted_calendar_claim",arguments:{requestId:crypto.randomUUID(),confirm:true,
    expectedPublisherRevision:null,mappedBlockCount:0,mappedBlockDigest:calendarStatus.calendarBlockDigest,mappingFingerprint:calendarStatus.mappingFingerprint}};
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",calendarClaim)),calendarStatus);
  await assert.rejects(hosted.native("semantic",await signed(first,"semantic",{...calendarClaim,arguments:{...calendarClaim.arguments,expectedPublisherRevision:calendarStatus.publisherRevision}})),err("unavailable"));
  calendarReply={...calendarStatus,mappingFingerprint:"f".repeat(64)};
  await assert.rejects(hosted.native("semantic",await signed(first,"semantic",calendarClaim)),err("unavailable"));
  const calendarID=crypto.randomUUID(),calendarVersion=crypto.randomUUID(),calendarStart="2026-12-23T10:00:00Z";
  const calendarPayload={title:"Synthetic calendar",plannedStart:calendarStart,plannedSeconds:600,kindRaw:"commitment",flexibilityRaw:"fixed",
    stateRaw:"planned",createdAt:calendarStart,updatedAt:calendarStart,projectID:null,templateID:null,templateOccurrenceDay:null,
    isTemplateOverride:false,sessionID:null,actualStartedAt:null,actualEndedAt:null,isUnplannedTimeLog:false,
    integrationProtection:"calendar",privateDeletionProtected:false};
  const calendarApply={epoch:uuid,name:"anchor_hosted_calendar_apply",arguments:{requestId:crypto.randomUUID(),confirm:true,
    publisherRevision:calendarStatus.publisherRevision,mappedBlockCount:0,mappedBlockDigest:calendarStatus.calendarBlockDigest,
    mappingFingerprint:calendarStatus.mappingFingerprint,operations:[{action:"create",id:calendarID,expectedVersion:null,title:calendarPayload.title,
      plannedStart:calendarStart,plannedSeconds:600}]}};
  const calendarRecord={kind:"planBlock",id:calendarID,version:calendarVersion,modifiedAt:100,payload:JSON.stringify(calendarPayload)};
  const appliedCalendar={state:"applied",records:[calendarRecord],sequence:state.sequence};
  calendarReply=appliedCalendar;
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",calendarApply)),appliedCalendar);
  for(const operations of [[{...calendarApply.arguments.operations[0],eventKey:"private-provider-key"}],
      [calendarApply.arguments.operations[0],calendarApply.arguments.operations[0]]]) {
    const calls:number=calendarCalls;
    await assert.rejects(hosted.native("semantic",await signed(first,"semantic",{...calendarApply,arguments:{...calendarApply.arguments,operations}})));
    assert.equal(calendarCalls,calls);
  }
  for(const row of [{...calendarRecord,id:crypto.randomUUID()},{...calendarRecord,payload:JSON.stringify({...calendarPayload,externalEventKey:"private"})},
      {...calendarRecord,payload:JSON.stringify({...calendarPayload,plannedSeconds:1200})},
      {...calendarRecord,payload:JSON.stringify({...calendarPayload,integrationProtection:"both"})},
      {...calendarRecord,payload:JSON.stringify({...calendarPayload,stateRaw:"completed",sessionID:crypto.randomUUID()})}]) {
    calendarReply={...appliedCalendar,records:[row]};
    await assert.rejects(hosted.native("semantic",await signed(first,"semantic",calendarApply)),err("unavailable"));
  }
  const updateCalendar={...calendarApply,arguments:{...calendarApply.arguments,requestId:crypto.randomUUID(),operations:[{action:"update",id:calendarID,
    expectedVersion:calendarVersion,title:"Moved synthetic calendar",plannedStart:calendarStart,plannedSeconds:1200}]}};
  const movedPayload={...calendarPayload,title:"Moved synthetic calendar",plannedSeconds:1200};
  const updatedCalendarRecord={...calendarRecord,version:crypto.randomUUID(),payload:JSON.stringify(movedPayload)};
  const updatedCalendar={...appliedCalendar,records:[updatedCalendarRecord]};
  calendarReply=updatedCalendar;
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",updateCalendar)),updatedCalendar);
  for(const unsafe of [{...movedPayload,isTemplateOverride:true},{...movedPayload,sessionID:crypto.randomUUID()},
    {...movedPayload,stateRaw:"completed"},{...movedPayload,integrationProtection:"none"}]) {
    calendarReply={...updatedCalendar,records:[{...updatedCalendarRecord,payload:JSON.stringify(unsafe)}]};
    await assert.rejects(hosted.native("semantic",await signed(first,"semantic",updateCalendar)),err("unavailable"));
  }
  const removeCalendar={epoch:uuid,name:"anchor_hosted_calendar_remove",arguments:{requestId:crypto.randomUUID(),confirm:true,id:calendarID,expectedVersion:calendarVersion}};
  const removedCalendar={...appliedCalendar,records:[{...calendarRecord,version:crypto.randomUUID(),payload:null},
    {kind:"planRemoval",id:calendarID,version:crypto.randomUUID(),modifiedAt:100,payload:JSON.stringify({blockID:calendarID})}]};
  calendarReply=removedCalendar;
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",removeCalendar)),removedCalendar);
  calendarReply={...removedCalendar,records:[removedCalendar.records[0]]};
  await assert.rejects(hosted.native("semantic",await signed(first,"semantic",removeCalendar)),err("unavailable"));
  const calendarResolution={...calendarApply,name:"anchor_hosted_calendar_resolve"};
  calendarReply={state:"cancelled",records:[],sequence:state.sequence};
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",calendarResolution)),calendarReply);
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",calendarApply)),calendarReply);
  calendarReply={state:"cancelled",records:[calendarRecord],sequence:state.sequence};
  await assert.rejects(hosted.native("semantic",await signed(first,"semantic",calendarResolution)),err("unavailable"));
  calendarReply=appliedCalendar;
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",calendarResolution)),appliedCalendar);
  const duplicateCalendar=await signed(first,"semantic",calendarClaim);
  duplicateCalendar.payload=duplicateCalendar.payload.replace('"confirm":true','"confirm":false,"confirm":true');
  duplicateCalendar.signature=await first.signerKey.sign("semantic",duplicateCalendar.deviceId,duplicateCalendar.challenge,duplicateCalendar.payload,"fleet-icloud-hosted-v1","anchor");
  const beforeDuplicate=calendarCalls;
  await assert.rejects(hosted.native("semantic",duplicateCalendar),err("invalid_input"));
  assert.equal(calendarCalls,beforeDuplicate);
  const calendarRelease={epoch:uuid,name:"anchor_hosted_calendar_release",arguments:{requestId:crypto.randomUUID(),confirm:true,
    publisherRevision:calendarStatus.publisherRevision,mappingFingerprint:calendarStatus.mappingFingerprint}};
  calendarReply={...calendarStatus,isPublisher:false,publisherRevision:crypto.randomUUID()};
  assert.deepEqual(await hosted.native("semantic",await signed(first,"semantic",calendarRelease)),calendarReply);
  const liveCalendarCatalog=await f.rpc(bearer,"tools/list",undefined,undefined,worker,selected);
  assert.ok(!liveCalendarCatalog.result?.tools?.some(tool=>tool.name.startsWith("anchor_hosted_calendar_")));
  const watchTimerQuery={epoch:uuid,name:"anchor_hosted_timer_status",arguments:{}};
  const watchGoalQuery={epoch:uuid,name:"anchor_hosted_list_records",arguments:{kind:"goal",limit:1}};
  const signedWatchTimer=await signed(second,"semantic",watchTimerQuery);
  assert.deepEqual(await hosted.native("semantic",signedWatchTimer),idleWatchTimer);
  await assert.rejects(hosted.native("semantic",signedWatchTimer),err("invalid_device"));
  await assert.rejects(hosted.native("semantic",await signed(second,"semantic",{...watchTimerQuery,arguments:{unexpected:true}})));
  assert.equal(watchTimerCalls,1);
  watchTimerReply=runningWatchTimer;
  assert.deepEqual(await hosted.native("semantic",await signed(second,"semantic",watchTimerQuery)),runningWatchTimer);
  watchTimerReply={...runningWatchTimer,timer:{...runningWatchTimer.timer,payload:JSON.stringify({activeSessionID:watchCursor,planBlockID:null,capturePending:false})}};
  await assert.rejects(hosted.native("semantic",await signed(second,"semantic",watchTimerQuery)),err("unavailable"));
  const watchSessionPayload=JSON.parse(runningWatchTimer.session.payload);
  const pausedWatchTimer={...runningWatchTimer,session:{...runningWatchTimer.session,payload:JSON.stringify({...watchSessionPayload,stateRaw:"paused",runningSince:null,pausedAt:watchTimestamp})},elapsedSeconds:30,deadline:null};
  watchTimerReply=pausedWatchTimer;
  assert.deepEqual(await hosted.native("semantic",await signed(second,"semantic",watchTimerQuery)),pausedWatchTimer);
  for(const wrongSession of [{...watchSessionPayload,runningSince:null},{...watchSessionPayload,endedAt:watchTimestamp},
      {...watchSessionPayload,stateRaw:"paused",runningSince:watchTimestamp},{...watchSessionPayload,stateRaw:"paused",runningSince:null,endedAt:watchTimestamp}]) {
    watchTimerReply={...runningWatchTimer,session:{...runningWatchTimer.session,payload:JSON.stringify(wrongSession)}};
    await assert.rejects(hosted.native("semantic",await signed(second,"semantic",watchTimerQuery)),err("unavailable"));
  }
  for(const invalidTimer of [{...runningWatchTimer,deadline:runningWatchTimer.deadline+1000},
    {...runningWatchTimer,elapsedSeconds:29},{...pausedWatchTimer,elapsedSeconds:31},
    {...idleWatchTimer,timer:{...idleWatchTimer.timer,payload:JSON.stringify({activeSessionID:null,planBlockID:null,capturePending:true})}},
    {...idleWatchTimer,timer:{...idleWatchTimer.timer,payload:JSON.stringify({activeSessionID:null,planBlockID:uuid,capturePending:false})}}]) {
    watchTimerReply=invalidTimer;
    await assert.rejects(hosted.native("semantic",await signed(second,"semantic",watchTimerQuery)),err("unavailable"));
  }
  watchTimerReply=idleWatchTimer;
  for(const arguments_ of [{kind:"planBlock"},{kind:"quarterGoal"},{kind:"goal",limit:21},{kind:"goal",afterID:"private-provider-key"}]) {
    await assert.rejects(hosted.native("semantic",await signed(second,"semantic",{...watchGoalQuery,arguments:arguments_})));
  }
  assert.equal(watchGoalCalls,0);
  assert.deepEqual(await hosted.native("semantic",await signed(second,"semantic",watchGoalQuery)),watchGoalsReply);
  watchGoalsReply={records:[],nextAfterID:watchCursor,sequence:0};
  assert.deepEqual(await hosted.native("semantic",await signed(second,"semantic",{...watchGoalQuery,arguments:{kind:"goal",afterID:uuid,limit:1}})),watchGoalsReply);
  for(const badPage of [
    {records:[{...watchGoalRecord,kind:"savedTag",payload:JSON.stringify({name:"Synthetic tag",createdAt:watchTimestamp,archivedAt:null,tintIndex:1})}],nextAfterID:null,sequence:0},
    {records:[watchGoalRecord,watchGoalRecord],nextAfterID:null,sequence:0},
    {records:[watchGoalRecord],nextAfterID:"00000000-0000-0000-0000-000000000000",sequence:0},
    {records:[{...watchGoalRecord,payload:JSON.stringify({...JSON.parse(watchGoalRecord.payload),privateNote:"hidden"})}],nextAfterID:null,sequence:0},
  ]) {
    watchGoalsReply=badPage;
    await assert.rejects(hosted.native("semantic",await signed(second,"semantic",watchGoalQuery)),err("unavailable"));
  }
  const command={epoch:uuid,name:"anchor_hosted_timer_command",arguments:{requestId:uuid,confirm:true,action:"pause_focus",sessionID:uuid,
    expectedTimerVersion:uuid,expectedSessionVersion:uuid}};
  const invalid=await signed(first,"semantic",{...command,arguments:{...command.arguments,confirm:false}});
  await assert.rejects(hosted.native("semantic",invalid));
  const crossProduct=await signed(first,"semantic",command);
  await assert.rejects(hosted.native("semantic",{...crossProduct,signature:await first.signerKey.sign("semantic",crossProduct.deviceId,
    crossProduct.challenge,crossProduct.payload,"fleet-icloud-hosted-v1","calorie")}),err("invalid_device"));
  const readDay=await hosted.native("semantic",await signed(second,"semantic",{epoch:uuid,name:"anchor_hosted_get_planner_day",arguments:{day:"2026-12-23",timeZone:"UTC"}}));
  assert.ok(readDay && "version" in readDay);
  const work=await signed(first,"semantic",command);
  const response=await worker.fetch(new Request(selected.origin+"/icloud/hosted/semantic",{method:"POST",
    headers:{"Content-Type":"application/json"},body:JSON.stringify(work)}),env);
  assert.equal(response.status,200);
  const result=await response.json() as {state:string;deviceEffectsConfirmed:boolean};
  assert.equal(result.state,"applied");assert.equal(result.deviceEffectsConfirmed,false);
  assert.deepEqual(lastGrant,{deviceId:first.start.deviceId,epoch:uuid,nativeRevision:state.nativeRevision});
  await assert.rejects(hosted.native("semantic",work),err("invalid_device"));
  assert.equal(semanticCalls,1);
  const after=await f.rpc(bearer,"tools/list",undefined,undefined,worker,selected);
  assert.ok(after.result?.tools?.some(tool=>tool.name==="anchor_hosted_get_record"));
  for(const name of ["anchor_hosted_get_quarter_goal_review","anchor_hosted_list_quarter_review_items","anchor_hosted_get_category_drift"])
    assert.ok(after.result?.tools?.some(tool=>tool.name===name));
  const weekly=await f.rpc(readBearer,"tools/call","anchor_hosted_get_quarter_goal_review",week,worker,selected);
  assert.equal(weekly.result?.isError,false);assert.equal(forwardedBearer,`Bearer ${readBearer}`);
  assert.deepEqual(weekly.result?.structuredContent?.item,review);
  assert.deepEqual(await hosted.native("semantic",await signed(second,"semantic",{epoch:uuid,name:"anchor_hosted_get_quarter_goal_review",arguments:week})),review);
  const {generation:_,...goalDefinition}=quarterGoal;
  const save={...goalDefinition,action:"save_quarter_goal",expectedVersion:null,requestId:uuid,confirm:true};
  assert.equal((await f.rpc(readBearer,"tools/call","anchor_hosted_execute",save,worker,selected)).result?.structuredContent?.error?.code,"insufficient_scope");
  assert.equal(quarterWrites,0);
  const {expectedVersion:omittedMcpVersion,...invalidMcpSave}=save;
  assert.equal((await f.rpc(bearer,"tools/call","anchor_hosted_execute",invalidMcpSave,worker,selected)).result?.structuredContent?.error?.code,"invalid_input");
  assert.equal(quarterWrites,0);
  assert.equal((await f.rpc(bearer,"tools/call","anchor_hosted_execute",save,worker,selected)).result?.isError,false);
  assert.equal(quarterWrites,1);
  const forbidden=await f.rpc(bearer,"tools/call","anchor_hosted_execute",attributionAction,worker,selected);
  assert.equal(forbidden.result?.structuredContent?.error?.code,"invalid_input");
  assert.equal(attributionCalls,0);assert.equal(quarterWrites,1);
  const nativeAttribution={epoch:uuid,name:"anchor_hosted_execute",arguments:attributionAction};
  const signedAttribution=await signed(second,"semantic",nativeAttribution);
  await hosted.native("semantic",signedAttribution);assert.equal(attributionCalls,1);
  await assert.rejects(hosted.native("semantic",signedAttribution),err("invalid_device"));assert.equal(attributionCalls,1);
  await assert.rejects(hosted.native("commit",await signed(second,"commit",{epoch:uuid,requestId:uuid,mutations:[{kind:quarterRecord.kind,id:quarterRecord.id,payload:quarterRecord.payload,expectedVersion:uuid}]})));
  const actualCommit={epoch:uuid,requestId:crypto.randomUUID(),mutations:[{kind:actualRecord.kind,id:actualRecord.id,payload:actualRecord.payload,expectedVersion:uuid}]};
  for(const payload of [leakedActual,duplicateActual,JSON.stringify({...historicalActual,sourceSessionID:null}),
    JSON.stringify({...historicalActual,sourceSessionID:"11111111-1111-0111-1111-111111111111"}),
    JSON.stringify({...historicalActual,sourcePlanID:crypto.randomUUID()})]) {
    await assert.rejects(hosted.native("commit",await signed(second,"commit",{...actualCommit,mutations:[{...actualCommit.mutations[0]!,payload}]})));
  }
  await assert.rejects(hosted.native("commit",await signed(second,"commit",{...actualCommit,mutations:[{...priorityKey,payload:duplicatePriority,expectedVersion:uuid}]})));
  assert.equal(rawCommitCalls,0);
  await hosted.native("commit",await signed(second,"commit",actualCommit));
  assert.equal(rawCommitCalls,1);
  const omittedCommit={epoch:uuid,requestId:crypto.randomUUID(),mutations:[{kind:"actualEntry",id:uuid,expectedVersion:uuid}]};
  const signedOmittedCommit=await signed(second,"commit",omittedCommit);
  await assert.rejects(hosted.native("commit",{...signedOmittedCommit,payload:JSON.stringify({...omittedCommit,mutations:[{...omittedCommit.mutations[0]!,payload:null}]})}),err("invalid_device"));
  await hosted.native("commit",signedOmittedCommit);
  assert.deepEqual(lastRawCommit,[{...omittedCommit.mutations[0]!,payload:null}]);
  const omittedVersion={epoch:uuid,requestId:crypto.randomUUID(),mutations:[{kind:"actualEntry",id:uuid,payload:actualRecord.payload}]};
  await hosted.native("commit",await signed(second,"commit",omittedVersion));
  assert.deepEqual(lastRawCommit,[{...omittedVersion.mutations[0]!,expectedVersion:null}]);
  const omittedBoth={epoch:uuid,requestId:crypto.randomUUID(),mutations:[{kind:"actualEntry",id:uuid}]};
  await hosted.native("commit",await signed(second,"commit",omittedBoth));
  assert.deepEqual(lastRawCommit,[{...omittedBoth.mutations[0]!,payload:null,expectedVersion:null}]);
  await assert.rejects(hosted.native("commit",await signed(second,"commit",{...omittedBoth,mutations:[{kind:"quarterGoal",id:"2027Q1/learning"}]})));
  await assert.rejects(hosted.native("commit",await signed(second,"commit",{...omittedBoth,mutations:[{kind:"unapprovedPrivateKind",id:uuid}]})));
  assert.equal(rawCommitCalls,4);
  const deletion={action:"delete_schedule_occurrence",id:uuid,expectedVersion:uuid,day:week.weekStart,timeZone:week.timeZone,
    expectedExclusionVersion:null,requestId:crypto.randomUUID(),confirm:true};
  const archived=await f.rpc(bearer,"tools/call","anchor_hosted_execute",deletion,worker,selected);
  assert.equal(archived.result?.isError,false);
  wrongHistoryReceipt=true;
  assert.equal((await f.rpc(bearer,"tools/call","anchor_hosted_execute",{...deletion,requestId:crypto.randomUUID()},worker,selected)).result?.isError,true);
  wrongHistoryReceipt=false;
  assert.ok(!after.result?.tools?.some(tool=>tool.name==="connect_icloud"));
  const read=await f.rpc(readBearer,"tools/call","anchor_hosted_get_record",{kind:"savedTag",id:uuid},worker,selected);
  assert.equal(read.result?.isError,false);
  assert.equal(forwardedBearer,`Bearer ${readBearer}`);
  unsafeRecord=true;
  const leaked=await f.rpc(readBearer,"tools/call","anchor_hosted_get_record",{kind:"savedTag",id:uuid},worker,selected);
  assert.equal(leaked.result?.structuredContent?.error?.code,"unavailable");
  unsafeRecord=false;duplicatePayload=true;
  const projected=await f.rpc(readBearer,"tools/call","anchor_hosted_get_record",{kind:"savedTag",id:uuid},worker,selected);
  assert.equal(projected.result?.isError,false);
  assert.ok(!JSON.stringify(projected.result?.structuredContent).includes("hidden value"));
  duplicatePayload=false;
  const analytics=await f.rpc(readBearer,"tools/call","anchor_hosted_get_analytics",{metric:"hour",from:"2026-12-22T00:00:00Z",to:"2026-12-23T00:00:00Z",timeZone:"UTC"},worker,selected);
  assert.equal(analytics.result?.isError,false);
  const denied=await f.rpc(readBearer,"tools/call","anchor_hosted_timer_command",command.arguments,worker,selected);
  assert.equal(denied.result?.structuredContent?.error?.code,"insufficient_scope");
  const protectedDelete={action:"delete_actual_entry",id:uuid,expectedVersion:uuid,requestId:uuid,confirm:true,preservePrivate:true};
  const forgedMcp=await f.rpc(bearer,"tools/call","anchor_hosted_execute",protectedDelete,worker,selected);
  assert.equal(forgedMcp.result?.isError,true);
  await hosted.native("semantic",await signed(second,"semantic",{epoch:uuid,name:"anchor_hosted_execute",arguments:protectedDelete}));
  assert.equal(preserveCalls,1);
  await assert.rejects(hosted.native("semantic",await signed(second,"semantic",{epoch:uuid,name:"anchor_hosted_execute",arguments:{...protectedDelete,preservePrivate:false}})));
  assert.equal(preserveCalls,1);
  let replacement=await prepare("replace",first.start.deviceId,"owner-web-token",true);
  await hosted.finish(replacement.finish);
  for(let index=0;index<22;index++) {
    replacement=await prepare("replace",replacement.start.deviceId);
    await hosted.finish(replacement.finish);
  }
  const fence=await hosted.forSubject(subject);
  assert.ok(fence);
  const listed=await hosted.listReplicas(fence);
  assert.equal(listed.nextAfterDeviceId,null);
  assert.deepEqual(new Set(listed.devices.filter(device=>device.active).map(device=>device.deviceId)),new Set([replacement.start.deviceId,second.start.deviceId]));
  assert.equal((await hosted.native("status",await signed(first,"status",{})) as HostedAuthority).nativeAllowed,false);
  assert.equal((await hosted.native("status",await signed(second,"status",{})) as HostedAuthority).nativeAllowed,true);
  assert.equal((await hosted.native("status",await signed(replacement,"status",{})) as HostedAuthority).nativeAllowed,true);
  await assert.rejects(hosted.challenge({deviceId:first.start.deviceId,purpose:"semantic"}),err("invalid_device"));
  assert.equal((await hosted.native("revoke",await signed(replacement,"revoke",{epoch:uuid})) as HostedAuthority).nativeAllowed,false);
  assert.equal((await hosted.native("status",await signed(second,"status",{})) as HostedAuthority).nativeAllowed,true);
  assert.equal(members.size,1);
  const remote=await prepare("add");await hosted.finish(remote.finish);
  const staleReplacement=await prepare("replace",remote.start.deviceId);
  const revokeResult=await f.rpc(bearer,"tools/call","revoke_hosted_device_access",{deviceId:remote.start.deviceId,confirm:true},worker,selected);
  assert.equal(revokeResult.result?.isError,false);
  assert.equal((await hosted.native("status",await signed(remote,"status",{})) as HostedAuthority).nativeAllowed,false);
  await assert.rejects(hosted.finish(staleReplacement.finish),err("consent_changed"));
  assert.equal(members.size,1);
  const another=await prepare("add");await hosted.finish(another.finish);
  const manifest={epoch:uuid,sequence:0,count:1,digest:"b".repeat(64),confirm:true};
  failErase=true;
  await assert.rejects(hosted.native("erase",await signed(second,"erase",manifest)),/lost erase response/u);
  assert.equal((await hosted.native("status",await signed(second,"status",{})) as HostedAuthority).state,"frozen");
  assert.equal((await hosted.native("status",await signed(another,"status",{})) as HostedAuthority).nativeAllowed,false);
  assert.equal((await hosted.native("erase",await signed(second,"erase",manifest)) as HostedAuthority).state,"frozen");
  await assert.rejects(hosted.native("erase",await signed(second,"erase",{...manifest,digest:"c".repeat(64)})),err("consent_changed"));
  await assert.rejects(hosted.challenge({deviceId:another.start.deviceId,purpose:"erase"}),err("invalid_device"));
  assert.throws(()=>f.sql.prepare("INSERT INTO icloud_sessions(product,subject,apple_owner) VALUES(?,?,?)").run(selected.id,subject,owner));
  assert.ok(f.remoteRequests.every(path=>path.endsWith("/public/users/current")));
});

test("Anchor hosted catalogue marker retains read/write scopes and is absent while dormant", async () => {
  const base=HOSTED_ROUTES["/anchor/mcp"]!;
  const groups=["anchor","anchor-icloud-read","anchor-icloud"];
  const dormant=routeForActivation(base,groups);
  assert.equal(dormant.toolScopes?.anchor_hosted_get_record,undefined);
  const markerless=routeForActivation(base,[]);
  assert.ok(markerless.kind==="native");
  assert.equal(markerless.upstreamUrl,"https://anchor-icloud-mcp.sarthakagrawal927.workers.dev/mcp");
  assert.equal(markerless.toolScopes?.anchor_create_tag,undefined);
  const active=routeForActivation(base,[...groups,"anchor-hosted-journal"]);
  assert.deepEqual(active.toolScopes?.anchor_hosted_get_record,["anchor.read"]);
  assert.deepEqual(active.toolScopes?.anchor_hosted_get_analytics,["anchor.read"]);
  assert.deepEqual(active.toolScopes?.anchor_hosted_execute,["anchor.read","anchor.icloud.write"]);
  assert.deepEqual(active.toolScopes?.revoke_hosted_device_access,["anchor.read","anchor.icloud.write"]);
  const readOnly=routeForActivation(base,["anchor-icloud-read","anchor-hosted-journal"]);
  assert.deepEqual(readOnly.toolScopes?.anchor_hosted_timer_status,["anchor.read"]);
  assert.equal(readOnly.toolScopes?.anchor_hosted_timer_command,undefined);
});


test("the dedicated Calorie gateway exposes hosted setup only for its qualified companion catalogue", async t => {
  const f=await hostedFixture(t);
  const worker=createPrivateICloudWorker(product,calorieTools,{hostedJournal:true,execution:{specs:tools,automatic:true}});
  const route=HOSTED_ROUTES["/calorie/mcp"]!;
  const upstream=async(input:URL|Request|string,init?:RequestInit)=>{
    assert.equal(String(input),"https://calorie-icloud-mcp.sarthakagrawal927.workers.dev/mcp");
    return worker.fetch(new Request(product.origin+"/mcp",init),f.env);
  };
  async function catalogue(who:string,token:string,groups:string[]) {
    const request=new Request("https://calorie-mcp.significanthobbies.com/calorie/mcp",{method:"POST",
      headers:{"Content-Type":"application/json","Authorization":`Bearer ${token}`},
      body:JSON.stringify({jsonrpc:"2.0",id:"catalogue",method:"tools/list"})});
    const result=await handleHostedRequest(request,upstream,{grant:{subject:who,product:"calorie",resource:route.oauthAudience!,
      scope:"calorie.read",scopes:["calorie.read","calorie.write","offline_access"]},upstreamToken:token},undefined,{writeProducts:groups});
    assert.equal(result.status,200);
    const reply=await result.json() as {result:{tools:{name:string}[]}};
    return reply.result.tools.map(tool=>tool.name);
  }
  assert.ok(!(await catalogue(subject,f.full,["calorie"])).includes("begin_hosted_journal_migration"));
  assert.ok((await catalogue(subject,f.full,["calorie","calorie-hosted-journal"])).includes("begin_hosted_journal_migration"));
  assert.ok(!(await catalogue(otherSubject,f.other,["calorie","calorie-hosted-journal"])).includes("begin_hosted_journal_migration"));
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM icloud_hosted_tickets").get()!.count,0);
  assert.equal(f.sql.prepare("SELECT count(*) AS count FROM icloud_hosted_authorities").get()!.count,0);
});


test("hosted Anchor retention is signed-native-only and safe privacy flags are monotonic",()=>{
  const base={requestId:uuid,confirm:true,id:uuid,expectedVersion:uuid,preservePrivate:true};
  const day={day:"2026-12-23",timeZone:"UTC"};
  const cases=[
    {...base,action:"delete_actual_entry"},
    {...base,action:"delete_time_log"},
    {...base,action:"delete_plan_block"},
    {...base,...day,action:"archive_schedule_template"},
    {...base,...day,action:"reconcile_schedule_template"},
    {...base,...day,action:"save_schedule_template",title:"synthetic",projectID:null,kindRaw:"focus",flexibilityRaw:"fixed",
      startMinutesFromMidnight:600,plannedSeconds:600,weekdayMask:31,isBehaviorHabit:false,habitUsesSuggestedTime:false},
  ];
  for(const args of cases) {
    assert.throws(()=>parseAnchorHostedTool("anchor_hosted_execute",args));
    assert.deepEqual(parseAnchorHostedTool("anchor_hosted_execute",args,true),args);
    assert.throws(()=>parseAnchorHostedTool("anchor_hosted_execute",{...args,preservePrivate:false},true));
  }
  const save={requestId:uuid,confirm:true,id:uuid,expectedVersion:null,action:"save_time_log",expectedReviewVersion:null,
    title:"synthetic",start:"2026-12-23T10:00:00Z",end:null,kindRaw:"focus",projectID:null,privateDeletionProtected:true};
  assert.deepEqual(parseAnchorHostedTool("anchor_hosted_execute",save,true),save);
  assert.throws(()=>parseAnchorHostedTool("anchor_hosted_execute",{...save,privateDeletionProtected:false}));
  const {expectedReviewVersion,...missingReview}=save;
  assert.throws(()=>parseAnchorHostedTool("anchor_hosted_execute",missingReview,true));
  const distraction={requestId:uuid,confirm:true,action:"record_distraction",sessionID:uuid,expectedTimerVersion:uuid,
    expectedSessionVersion:uuid,distractionID:uuid,didReturnToFocus:true};
  assert.deepEqual(parseAnchorHostedTool("anchor_hosted_timer_command",distraction,true),distraction);
  assert.throws(()=>parseAnchorHostedTool("anchor_hosted_timer_command",{...distraction,note:"synthetic private note"},true));
});

test("Calorie routes shared results and workouts only through the enrolled authority",async t=>{
  const f=await hostedFixture(t);
  const worker=createPrivateICloudWorker(product,calorieTools,{hostedJournal:true,execution:{specs:tools,automatic:true}});
  const list=async()=> (await f.actualRpc(f.full,"tools/list",undefined,undefined,worker)).result?.tools?.map(tool=>tool.name);
  assert.ok(!(await list())?.includes("save_workout"));
  const device=await f.enrollment();
  assert.equal((await f.post("enroll/finish",device.finish)).status,200);
  const epoch=f.state().epoch;
  await f.native(device,"activate",{epoch,count:3,digest:"a".repeat(64)});
  const kinds=["workout","labReport","healthAccess"];
  const mutations=kinds.map(kind=>({kind,id:uuid,expectedVersion:null,payload:"{}"}));
  assert.equal((await f.native(device,"commit",{epoch,requestId:crypto.randomUUID(),mutations})).status,200);
  const names=await list();
  for(const name of ["get_daily_metrics","list_events","list_workouts","get_workout","save_workout","delete_workout","list_reports","get_report","list_markers","get_history","compare_reports","stage_report_import","confirm_report_import","delete_report"])assert.ok(names?.includes(name),name);
  const input={id:uuid,requestId:crypto.randomUUID(),expectedVersion:uuid,confirm:true};
  let calls=0;
  t.mock.method(f.service,"tool",async (_principal:HostedPrincipal, request:Parameters<CalorieHostedJournalService["tool"]>[1])=>{
    if(request.tool==="list_reports" || request.tool==="list_workouts"){
      return {ok:false,state:"rejected",error:{code:"consent_changed",message:"untrusted provider text"}};
    }
    if(request.tool==="stage_report_import"){
      return {ok:true,state:"read",data:{report:(request.args as {report:object}).report,preview:"c".repeat(64)}};
    }
    calls++;
    return {ok:true,state:"applied",data:{id:uuid,version:uuid,modifiedAt:100,deleted:true}};
  });
  for(const [action,setting] of [["list_workouts","Workouts & routines"],["list_reports","Shared lab results"]] as const){
    const denied=(await f.rpc(f.read,action,{})).result!;
    assert.equal(denied.isError,true);
    assert.ok(JSON.stringify(denied).includes(setting));
    assert.ok(!JSON.stringify(denied).includes("untrusted provider text"));
  }
  await f.rpc(f.read,"delete_report",input);
  await f.rpc(f.full,"delete_report",{...input,confirm:false});
  assert.equal(calls,0);
  assert.equal((await f.rpc(f.full,"delete_report",input)).result!.isError,false);
  assert.equal(calls,1);

  const report={
    recordType:"labReport",id:crypto.randomUUID(),lab:"Example",patient:"Synthetic",
    timed:true,collected:"2026-09-02T14:00:00Z",zone:"UTC",
    rows:Array.from({length:330},(_,i)=>({
      id:crypto.randomUUID(),label:"Synthetic marker "+i,result:"<12",unit:"ng/mL",
      range:"10-55",method:"Example method",specimen:"Serum",flag:"Normal",verified:true,page:1
    }))
  };
  assert.ok(JSON.stringify(report).length>64000);
  const preview=await f.rpc(f.read,"stage_report_import",{report,expectedVersion:null});
  assert.equal(preview.result?.isError,false);
  assert.equal(calls,1);
});

test("Calorie screen requires a signed one-time preview and the original requesting connection", async t => {
  const f = await hostedFixture(t);
  await f.browserConnected();
  const device = await f.enrollment();
  assert.equal((await f.post("enroll/finish",device.finish)).status,200);
  const activate = await f.native(device,"activate",{epoch:f.state().epoch,count:3,digest:"a".repeat(64)});
  assert.equal(activate.status,200);
  const name = "request_app_screenshot";
  const call = async (args:object, grant=f.full) => (await f.rpc(grant,name,args)).result as unknown as {
    isError:boolean; structuredContent:{item:{requestToken:string;status:string;code:string}}; content:{type:string;data?:string}[]
  };
  const ask = {confirm:true};
  const pending = async () => (await f.native(device,"status",{})).data.screenRequest as {requestId:string}|undefined;
  assert.equal((await call(ask,f.read)).isError,true);
  assert.equal((await call({})).isError,true);
  assert.equal(await pending(),undefined);
  const start = (await call(ask)).structuredContent.item;
  assert.equal(start.status,"waiting");
  const poll = {...ask,requestToken:start.requestToken};
  assert.equal((await call(ask)).isError,true);
  const requestId = (await pending())!.requestId;
  assert.equal(requestId.slice(0,6),start.code);
  const jpeg = "/9j/2Q==";
  const reply = {...ask,requestId,jpeg};
  for (const invalid of ["", "YWJj", "/9j/AAAA", "AAAA".repeat(80_001)]) {
    assert.equal((await f.native(device,"semantic",{...reply,jpeg:invalid})).status,400);
  }
  assert.equal((await call(poll)).structuredContent.item.status,"waiting");
  assert.equal((await f.native(device,"semantic",reply)).status,200);
  assert.equal(await pending(),undefined);
  assert.equal((await f.native(device,"semantic",reply)).status,403);
  assert.equal((await call({...ask,requestToken:"f".repeat(64)})).isError,true);
  assert.equal((await call(poll,await f.grant("calorie.write calorie.read"))).isError,true);
  const result = await call(poll);
  assert.equal(result.content[1]?.data,jpeg);
  assert.equal(result.content[1]?.type,"image");
  assert.ok(!JSON.stringify(result.structuredContent).includes(jpeg));
  assert.equal((await call(poll)).isError,true);
  const next = (await call(ask)).structuredContent.item;
  assert.equal((await f.native(device,"semantic",{...ask,requestId:(await pending())!.requestId,jpeg:null})).status,200);
  assert.equal((await call({...ask,requestToken:next.requestToken})).structuredContent.item.status,"declined");
  const expired = (await call(ask)).structuredContent.item;
  const stale = (await pending())!.requestId;
  f.sql.exec("UPDATE calorie_screen_requests SET expires_at=0");
  assert.equal(await pending(),undefined);
  assert.equal((await f.native(device,"semantic",{...reply,requestId:stale})).status,403);
  assert.equal((await call({...ask,requestToken:expired.requestToken})).isError,true);
  const lost = (await call(ask)).structuredContent.item;
  assert.equal((await f.native(device,"semantic",{...reply,requestId:(await pending())!.requestId})).status,200);
  assert.equal((await call(ask,await f.grant("calorie.write calorie.read"))).isError,true);
  const replaced = (await call(ask)).structuredContent.item;
  assert.equal((await call({...ask,requestToken:lost.requestToken})).isError,true);
  const replacedId = (await pending())!.requestId;
  f.state().consentRevision++;
  assert.equal(await pending(),undefined);
  assert.equal((await f.native(device,"semantic",{...reply,requestId:replacedId})).status,403);
  assert.equal((await call({...ask,requestToken:replaced.requestToken})).isError,true);
  const last = (await call(ask)).structuredContent.item;
  assert.equal((await f.native(device,"semantic",{...reply,requestId:(await pending())!.requestId})).status,200);
  f.sql.exec("UPDATE calorie_screen_requests SET expires_at=0");
  assert.equal((await call({...ask,requestToken:last.requestToken})).isError,true);
  await f.hosted.cleanup();
  assert.equal(f.sql.prepare("SELECT count(*) AS n FROM calorie_screen_requests").get()!.n,0);
});
