import assert from "node:assert/strict";
import test from "node:test";
import { publicationFailure, buildPublication, parseMonitorReceipt, publishMonitor } from "./publish-monitor.mjs";

const env = {
  GITHUB_RUN_ID: "123456",
  GITHUB_RUN_ATTEMPT: "2",
  GITHUB_SHA: "a".repeat(40),
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://runner.actions.githubusercontent.com/token?format=jwt",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request-token",
};
const receipt = {
  schemaVersion: 1,
  checkedAt: "2026-12-19T09:10:10.000Z",
  ok: false,
  checks: [
    { plugin: "anchor", id: "direct-oauth-challenge", status: "passed", evidence: { detail: "must-not-publish" } },
    { plugin: "saas-maker", id: "first-party-initialize", status: "failed", errorCode: "initialize_status_invalid", evidence: { detail: "must-not-publish" } },
    { plugin: "starboard", id: "pagination", status: "skipped", skipReason: "pagination_dataset_too_small" },
  ],
  summary: { passed: 1, failed: 1, skipped: 1, total: 3 },
};

test("publication keeps failure and skip evidence without provider data", async () => {
  const publication = buildPublication(receipt, env);
  assert.deepEqual(publication, {
    schemaVersion: 1, checkedAt: receipt.checkedAt,
    checks: receipt.checks.map(({ evidence, ...check }) => check),
    summary: receipt.summary, runId: "123456", runAttempt: 2, sourceRevision: env.GITHUB_SHA,
  });
  assert.ok(!JSON.stringify(publication).includes("must-not-publish"));
  let calls = 0;
  const result = await publishMonitor(receipt, { env, fetchImpl: async (input, init) => {
    calls++;
    assert.equal(init.redirect, "error");
    if (calls === 1) {
      assert.equal(new URL(input).origin, "https://runner.actions.githubusercontent.com");
      assert.equal(new URL(input).searchParams.get("audience"), "https://app-health-fleet.sassmaker.com/_internal/fleet-collectors/mcp-health/observations#POST");
      assert.equal(init.headers.authorization, "Bearer synthetic-request-token");
      return Response.json({ value: "synthetic.jwt.assertion" });
    }
    assert.equal(String(input), "https://app-health-fleet.sassmaker.com/_internal/fleet-collectors/mcp-health/observations");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.authorization, "Bearer synthetic.jwt.assertion");
    assert.deepEqual(JSON.parse(init.body), publication);
    assert.ok(!init.body.includes("synthetic"));
    return Response.json({ accepted: true, state: "accepted" });
  } });
  assert.deepEqual(result, receipt.summary);
  assert.equal(calls, 2);
});

test("reject malformed, ambiguous or mismatched monitor receipts before requesting a token", async () => {
  let requested = false;
  const reject = async (badReceipt, badEnv = env) => {
    await assert.rejects(publishMonitor(badReceipt, {
      env: badEnv,
      fetchImpl: async () => { requested = true; throw Error("unexpected"); },
    }));
  };
  await reject({ ...receipt, summary: { ...receipt.summary, failed: 0 } });
  await reject({ ...receipt, checks: [...receipt.checks, receipt.checks[0]] });
  await reject({ ...receipt, checks: [{ ...receipt.checks[1], errorCode: "private detail" }] });
  await reject(receipt, { ...env, GITHUB_RUN_ATTEMPT: "01" });
  await reject(receipt, { ...env, ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.com/token" });
  assert.equal(requested, false);
});

test("only the exact successful receiver acknowledgement qualifies publication", async () => {
  for (const result of [
    () => Response.json({ accepted: false, state: "accepted" }),
    () => Response.json({ accepted: true, state: "invalid" }),
    () => Response.json({ error: "conflict" }, { status: 409 }),
    () => Response.redirect("https://example.com", 302),
  ]) {
    let calls = 0;
    await assert.rejects(publishMonitor(receipt, { env, fetchImpl: async () =>
      ++calls === 1 ? Response.json({ value: "synthetic.jwt.assertion" }) : result(),
    }));
    assert.equal(calls, 2);
  }
  let calls = 0;
  assert.deepEqual(await publishMonitor(receipt, { env, fetchImpl: async () =>
    ++calls === 1 ? Response.json({ value: "synthetic.jwt.assertion" }) : Response.json({ accepted: true, state: "unchanged" }),
  }), receipt.summary);
});

test("discarded diagnostic evidence cannot consume the publication budget", async () => {
  const large = { ...receipt, checks: receipt.checks.map(check => ({
    ...check, evidence: { serverDetail: "x".repeat(70_000) },
  })) };
  const parsed = parseMonitorReceipt(Buffer.from(JSON.stringify(large)));
  let requests = 0;
  await publishMonitor(parsed, { env, fetchImpl: async (_input, init) => {
    if (++requests === 1) return Response.json({ value: "synthetic.jwt.assertion" });
    const publication = JSON.parse(init.body);
    assert.deepEqual(publication.checks, buildPublication(receipt, env).checks);
    assert.ok(Buffer.byteLength(init.body) < 64 * 1024);
    return Response.json({ accepted: true, state: "accepted" });
  } });
  assert.equal(requests, 2);
  assert.throws(() => parseMonitorReceipt(Buffer.alloc(1024 * 1024 + 1)), /too large/);
});

test("only the exact Paths extension retries HTTP 400 against the old collector", async () => {
  const paths = ["health","host-isolation","initialize","mutation-absence","pagination","representative-read","tools-readonly"]
    .map(id => ({ plugin: "paths", id, status: "passed" }));
  for (const status of [200, 400, 401, 403, 409, 500]) {
    const extended = { ...receipt, checks: [...receipt.checks, ...paths], summary: { ...receipt.summary, passed: 8, total: 10 } };
    const sent = [];
    const result = publishMonitor(extended, {env, fetchImpl: async (_url, init) => {
      if (!init.body) return Response.json({ value:"synthetic.jwt.assertion" });
      sent.push(JSON.parse(init.body));
      return Response.json({ accepted:true,state:"accepted" }, {status:sent.length === 1 ? status : 200});
    }});
    if (status === 400) {
      assert.deepEqual(await result, receipt.summary);
      assert.deepEqual(sent[1],buildPublication(receipt,env));
    } else if (status === 200) assert.deepEqual(await result,extended.summary);
    else await assert.rejects(result,/rejected/);
    assert.deepEqual(sent[0],buildPublication(extended,env));
    assert.equal(sent.length,status === 400 ? 2 : 1);
  }
});

test("limit compatibility to known checks and require a real acknowledgement", async () => {
  const paths = ["health","host-isolation","initialize","mutation-absence","pagination","representative-read","tools-readonly"]
    .map(id => ({plugin:"paths",id,status:"failed",errorCode:"probe_failed"}));
  for (const extra of [paths.slice(1), [...paths,{...paths[0],id:"new"}],
    [...paths,{...paths[0],plugin:"unknown"}], paths]) {
    for (const previous of [[],receipt.checks]) {
      const checks = previous.concat(extra);
      const n = status => checks.filter(row => row.status === status).length;
      const sent = [];
      await assert.rejects(publishMonitor({...receipt,checks,summary:{
        total:checks.length,passed:n("passed"),failed:n("failed"),skipped:n("skipped"),
      }},{env,fetchImpl: async (_url,init) => {
        if (!init.body) return Response.json({value:"test.jwt.token"});
        sent.push(JSON.parse(init.body));
        return new Response(null,{status:400});
      }}), /HTTP 400/);
      assert.equal(sent.length,extra===paths && previous.length ? 2 : 1);
      if (sent[1]) assert.deepEqual(sent[1],buildPublication(receipt,env));
    }
  }
});

test("only HTTP rejection codes are printable", () => {
  for (const code of [401,403,500]) {
    assert.equal(publicationFailure(new Error(`Monitor publication rejected (HTTP ${code})`)),
      `MCP monitor publication failed (HTTP ${code})`);
  }
  assert.equal(publicationFailure(new Error("private url or provider error")), "MCP monitor publication failed");
});
