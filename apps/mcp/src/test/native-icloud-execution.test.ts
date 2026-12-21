import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { NativeICloudExecution } from "../private-icloud/execution.js";
import { calorieExecutionTools } from "../private-icloud/calorie-records.js";
import { anchorExecutionTools } from "../private-icloud/anchor-commands.js";
import { anchorProduct, anchorTools } from "../private-icloud/anchor.js";
import { calorieProduct, calorieTools } from "../private-icloud/calorie.js";
import { createPrivateICloudWorker } from "../private-icloud/worker.js";
import { CloudKitError, type CloudKitProduct } from "../private-icloud/cloudkit.js";
import { digest, encrypt } from "../private-icloud/session.js";
import { HOSTED_ROUTES, routeForActivation } from "../hosted.js";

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
            async run() { return { meta: { changes: Number(statement.run(...args).changes) } }; },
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
    rejectDirect() { rejectDirect = true; }, failPublic() { failPublic = true; }, publicShape(shape: typeof publicShape) { publicShape = shape; }, disableDuringProof() { disableExecutionDuringProof = true; } };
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
  for (const name of Object.keys(anchorExecutionTools)) {
    const tool = list.find(entry => entry.name === name)!;
    assert.equal(tool.inputSchema.type, "object");
    assert.equal(tool.inputSchema.oneOf, undefined);
    assert.equal(tool.inputSchema.anyOf, undefined);
  }
  const command = list.find(entry => entry.name === "anchor_execute_command")!;
  const argsSchema = (command.inputSchema.properties as { args: { anyOf: { description: string }[] } }).args;
  assert.ok(argsSchema.anyOf.some(variant => variant.description === "Arguments for create_block."));
  assert.ok(argsSchema.anyOf.some(variant => variant.description === "Arguments for end_focus."));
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

test("only verified no-execution terminal codes release keys, never expired receipt metadata or uncertain outcomes", async t => {
  const f = await setup(t), device = await f.enroll();
  await f.heartbeat(device);
  for (const code of ["job_expired", "owner_unavailable"] as const) {
    const args = { ...deleteArgs, expectedVersion: code };
    await f.queue("delete_journal_record", args);
    const claim = (await f.heartbeat(device)).job!;
    await f.execution.complete(await f.signed(device, "complete", { jobId: claim.jobId, claimId: claim.claimId,
      resultJSON: JSON.stringify({ state: "rejected", errorCode: code }) }));
    const receipt = await f.execution.getJob(subject, claim.jobId);
    assert.equal(receipt.errorCode, code);
    assert.equal(f.sql.prepare("SELECT operation_key FROM icloud_execution_jobs WHERE job_id=?").get(claim.jobId)!.operation_key, null);
  }
  for (const [state, code] of [["indeterminate", "consent_changed"], ["rejected", "conflict"]] as const) {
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
