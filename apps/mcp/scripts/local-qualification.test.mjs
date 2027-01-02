import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectLocalQualification, localTargets, redactLocalQualification } from "./local-qualification.mjs";
import { buildPublication } from "./publish-monitor.mjs";
import { appendLocalQualification } from "./collect-local-qualification.mjs";

const checkedAt = "2026-12-19T09:10:10.000Z";
const head = "a".repeat(40);
const olderHead = "b".repeat(40);
const fakeGithub = ({ stale = [], fail = [], skipped = [], inaccessible = [], missingStep = [], badRun = [], mixedKnowledgeBase = null } = {}) => {
  const requests = [];
  const runIds = new Map(localTargets.map((target, index) => [String(index + 1), target]));
  const fetchImpl = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.github.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.authorization, undefined);
    requests.push(url.pathname + url.search);
    const [, owner, repository, tail] = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/(.+)$/);
    const repo = owner + "/" + repository;
    if (inaccessible.includes(repo)) return Response.json({}, { status: 403 });
    if (tail === "git/ref/heads/main") return Response.json({ ref: "refs/heads/main", object: { sha: head } });
    if (tail.startsWith("actions/workflows/")) {
      assert.equal(url.searchParams.get("branch"), "main");
      assert.equal(url.searchParams.get("status"), "completed");
      assert.equal(url.searchParams.get("per_page"), "1");
      const workflow = tail.split("/")[2];
      const [id, target] = [...runIds.entries()].find(([, target]) => target.repo === repo && target.workflow === workflow);
      const project = target.projectId;
      return Response.json({ workflow_runs: [{
        id: Number(id), head_sha: stale.includes(project) ? olderHead : head,
        head_branch: "main", head_repository: { full_name: badRun.includes(project) ? 123 : repo },
        event: "push", status: "completed", run_attempt: 2,
      }] });
    }
    const [, id] = tail.match(/^actions\/runs\/([0-9]+)\/attempts\/2\/jobs$/);
    assert.equal(url.searchParams.get("per_page"), "100");
    const target = runIds.get(id);
    const project = target.projectId;
    const conclusion = fail.includes(project) ? "failure" : skipped.includes(project) ? "skipped" : "success";
    return Response.json({ total_count: 1, jobs: [{
      name: target.job, status: "completed",
      steps: Array.from({ length: target.stepCount }, (_, index) => ({
        name: missingStep.includes(project) ? "An unrelated test" : target.step, status: "completed",
        conclusion: project === "knowledge-base" && mixedKnowledgeBase ? mixedKnowledgeBase[index] : conclusion,
      })),
    }] });
  };
  return { requests, fetchImpl };
};

test("qualifies only allowlisted completed CI steps at current main revision", async () => {
  const { requests, fetchImpl } = fakeGithub();
  const rows = await collectLocalQualification({ fetchImpl, checkedAt });
  assert.equal(rows.length, 13);
  assert.ok(rows.every(row => row.status === "passed" && row.sourceRevision === head && row.runRevision === head && row.step));
  assert.equal(requests.length, 38);
  assert.equal(requests.filter(path => path === "/repos/sass-maker/saas-maker/git/ref/heads/main").length, 1);
  assert.deepEqual(redactLocalQualification(rows), rows);
});

test("distinguishes stale CI, fixture failures, missing or skipped steps, and inaccessible data", async () => {
  const { requests, fetchImpl } = fakeGithub({
    stale: ["daddyrad", "posttrainllm"], fail: ["pace"], skipped: ["meme-lab"],
    inaccessible: ["High-Signal-App/techdata"], missingStep: ["app-health"], badRun: ["rolepatch"],
  });
  const rows = await collectLocalQualification({ fetchImpl, checkedAt });
  const project = id => rows.find(row => row.projectId === id);
  assert.equal(project("pace").status, "failed");
  assert.equal(project("posttrainllm").status, "stale");
  assert.equal(project("posttrainllm").runRevision, olderHead);
  assert.equal(project("daddyrad").step, null);
  for (const id of ["meme-lab", "techdata", "app-health", "rolepatch"]) {
    assert.equal(project(id).status, "unverified");
    assert.equal(project(id).step, null);
  }
  assert.equal(project("techdata").sourceRevision, null);
  assert.ok(requests.length < 38);
  assert.deepEqual(redactLocalQualification(rows), rows);
});

test("unavailable GitHub metadata preserves all rows without asserting device status", async () => {
  const rows = await collectLocalQualification({ fetchImpl: async () => { throw new Error("unavailable"); }, checkedAt });
  assert.equal(rows.length, 13);
  assert.ok(rows.every(row => row.status === "unverified" && row.sourceRevision === null && row.runId === null && row.step === null));
});

test("aggregate failures and incomplete mixed conclusions cannot prove a fixture failure", async () => {
  const { fetchImpl } = fakeGithub({ fail: ["free-ai", "daddyrad", "rolepatch", "codevetter", "pace"] });
  const rows = await collectLocalQualification({ fetchImpl, checkedAt });
  for (const id of ["free-ai", "daddyrad", "rolepatch", "codevetter"]) {
    const row = rows.find(row => row.projectId === id);
    assert.equal(row.status, "unverified");
    assert.equal(row.step, null);
  }
  assert.equal(rows.find(row => row.projectId === "pace").status, "failed");
  for (const incomplete of ["skipped", "cancelled", null]) {
    const mixed = fakeGithub({ mixedKnowledgeBase: ["failure", incomplete] });
    const rows = await collectLocalQualification({ fetchImpl: mixed.fetchImpl, checkedAt });
    const kb = rows.find(row => row.projectId === "knowledge-base");
    assert.equal(kb.status, "unverified");
    assert.equal(kb.step, null);
  }
});

test("appending preserves the protected receipt mode and existing content", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mcp-qualification-test-"));
  const receiptPath = join(directory, "receipt.json");
  try {
    await writeFile(receiptPath, JSON.stringify({ checks: [{ evidence: "original" }] }), { mode: 0o600 });
    const { fetchImpl } = fakeGithub();
    assert.equal(await appendLocalQualification(receiptPath, { fetchImpl, checkedAt }), 13);
    assert.equal((await stat(receiptPath)).mode & 0o777, 0o600);
    const receipt = JSON.parse(await readFile(receiptPath, "utf8"));
    assert.deepEqual(receipt.checks, [{ evidence: "original" }]);
    assert.equal(receipt.localQualification.length, 13);
  } finally {
    await unlink(receiptPath);
    await rmdir(directory);
  }
});

test("flagged wire extension is redacted, complete, and fail-closed", async () => {
  const { fetchImpl } = fakeGithub();
  const rows = await collectLocalQualification({ fetchImpl, checkedAt });
  const receipt = {
    schemaVersion: 1, checkedAt, ok: true,
    checks: [{ plugin: "anchor", id: "direct-oauth-challenge", status: "passed" }],
    summary: { total: 1, passed: 1, failed: 0, skipped: 0 },
  };
  const env = { GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1", GITHUB_SHA: head };
  const enabled = { ...env, FLEET_MCP_LOCAL_QUALIFICATION: "enabled" };
  const augmented = { ...receipt, localQualification: rows.map(row => ({ ...row, logs: "private evidence" })) };
  assert.deepEqual(buildPublication(augmented, env), buildPublication(receipt, env));
  const publication = buildPublication(augmented, enabled);
  assert.deepEqual(publication.localQualification, [...rows, {
    projectId: "anchor", repo: "Significant-Hobbies/anchor", workflow: "native-review.yml",
    checkedAt, status: "unverified", runId: null, sourceRevision: null, runRevision: null, step: null,
  }]);
  assert.equal(rows.some(row => row.projectId === "anchor"), false);
  assert.deepEqual(publication.summary, receipt.summary);
  assert.ok(!JSON.stringify(publication).includes("private evidence"));
  assert.deepEqual(buildPublication(receipt, enabled), buildPublication(receipt, env));
  for (const invalid of [
    rows.slice(1),
    [rows[1], ...rows.slice(1)],
    [{ ...rows[0], repo: "other/repo" }, ...rows.slice(1)],
    [{ ...rows[0], runRevision: olderHead }, ...rows.slice(1)],
    [{ ...rows[0], step: "Unknown step" }, ...rows.slice(1)],
    [{ ...rows[0], status: "failed" }, ...rows.slice(1)],
    [{ ...rows[0], status: "stale" }, ...rows.slice(1)],
  ]) {
    assert.throws(() => buildPublication({ ...receipt, localQualification: invalid }, enabled), /MCP/);
  }
});

test("inventory groups product transports and keeps Anchor hosted only", async () => {
  const { connectionInventory } = await import("./connection-inventory.mjs");
  const inventory = connectionInventory();
  assert.deepEqual(inventory.anchor.map(row => row.endpoint), ["https://mcp.significanthobbies.com/anchor/mcp"]);
  assert.deepEqual(inventory["app-health"].map(row => row.transport), ["gateway", "direct", "local"]);
  assert.equal(inventory["saas-maker"].find(row => row.transport === "gateway").endpoint, null);
  assert.equal(inventory["anime-list"].length, 2);
  assert.equal(Object.values(inventory).flat().filter(row => row.transport === "local").length, localTargets.length);
});
