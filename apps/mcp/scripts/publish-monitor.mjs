import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { redactLocalQualification } from "./local-qualification.mjs";

const endpoint = "https://app-health-fleet.sassmaker.com/_internal/fleet-collectors/mcp-health/observations";
const audience = endpoint + "#POST";
const batchLimit = 64 * 1024;
// The public diagnostic artifact includes discarded protocol evidence. Keep
// its input ceiling independent of the much smaller redacted wire payload.
const rawReceiptLimit = 1024 * 1024;
const identifier = /^[a-z0-9][a-z0-9-]{0,79}$/;
const reason = /^[a-z][a-z0-9_]{0,79}$/;
const runId = /^[1-9][0-9]{0,19}$/;
const attempt = /^[1-9][0-9]{0,5}$/;
const revision = /^[a-f0-9]{40}$/;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function parseMonitorReceipt(content) {
  if (!Buffer.isBuffer(content) || content.byteLength > rawReceiptLimit) throw new Error("Monitor receipt is too large");
  return JSON.parse(content);
}

export function buildPublication(receipt, env) {
  if (!record(receipt) || receipt.schemaVersion !== 1 ||
      typeof receipt.checkedAt !== "string" || !Number.isFinite(Date.parse(receipt.checkedAt)) ||
      new Date(receipt.checkedAt).toISOString() !== receipt.checkedAt ||
      !Array.isArray(receipt.checks) || !receipt.checks.length || receipt.checks.length > 256 ||
      !runId.test(env.GITHUB_RUN_ID ?? "") || !attempt.test(env.GITHUB_RUN_ATTEMPT ?? "") ||
      !revision.test(env.GITHUB_SHA ?? "")) {
    throw new Error("Invalid monitor publication");
  }
  const summary = { passed: 0, failed: 0, skipped: 0, total: receipt.checks.length };
  const seen = new Set();
  const checks = receipt.checks.map((check) => {
    if (!record(check) || typeof check.plugin !== "string" || !identifier.test(check.plugin) ||
        typeof check.id !== "string" || !identifier.test(check.id) ||
        !["passed", "failed", "skipped"].includes(check.status)) {
      throw new Error("Invalid monitor check");
    }
    const key = check.plugin + ":" + check.id;
    if (seen.has(key)) throw new Error("Duplicate monitor check");
    seen.add(key);
    const { plugin, id, status } = check;
    const safe = { plugin, id, status };
    if (status === "failed") {
      if (typeof check.errorCode !== "string" || !reason.test(check.errorCode)) throw new Error("Invalid monitor failure code");
      safe.errorCode = check.errorCode;
    } else if (status === "skipped") {
      if (typeof check.skipReason !== "string" || !reason.test(check.skipReason)) throw new Error("Invalid monitor skip reason");
      safe.skipReason = check.skipReason;
    }
    summary[status]++;
    return safe;
  });
  if (!record(receipt.summary) || !Object.keys(summary).every(key => receipt.summary[key] === summary[key]) ||
      receipt.ok !== (summary.failed === 0)) {
    throw new Error("Inconsistent monitor summary");
  }
  const publication = {
    schemaVersion: 1,
    checkedAt: receipt.checkedAt,
    checks,
    summary,
    runId: env.GITHUB_RUN_ID,
    runAttempt: Number(env.GITHUB_RUN_ATTEMPT),
    sourceRevision: env.GITHUB_SHA,
  };
  if (env.FLEET_MCP_LOCAL_QUALIFICATION === "enabled" && receipt.localQualification !== undefined) {
    publication.localQualification = redactLocalQualification(receipt.localQualification);
    // The original collector requires a fixed 14-row envelope. It can still
    // receive reports until app-health#347 is deployed. The new collector
    // validates and discards this tombstone. No probe runs for retired Anchor.
    publication.localQualification.push({
      projectId: "anchor", repo: "Significant-Hobbies/anchor", workflow: "native-review.yml",
      checkedAt: receipt.checkedAt, status: "unverified",
      runId: null, sourceRevision: null, runRevision: null, step: null,
    });
  }
  return publication;
}

export async function publishMonitor(receipt, { env = process.env, fetchImpl = fetch } = {}) {
  const publication = buildPublication(receipt, env);
  const body = JSON.stringify(publication);
  if (Buffer.byteLength(body) > batchLimit) throw new Error("Monitor publication is too large");
  let tokenUrl;
  try { tokenUrl = new URL(env.ACTIONS_ID_TOKEN_REQUEST_URL); }
  catch { throw new Error("GitHub OIDC token endpoint unavailable"); }
  if (tokenUrl.protocol !== "https:" || !tokenUrl.hostname.endsWith(".actions.githubusercontent.com") ||
      tokenUrl.username || tokenUrl.password || tokenUrl.port || !env.ACTIONS_ID_TOKEN_REQUEST_TOKEN) {
    throw new Error("GitHub OIDC token endpoint unavailable");
  }
  tokenUrl.searchParams.set("audience", audience);
  let token;
  try {
    const response = await fetchImpl(tokenUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: { authorization: "Bearer " + env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    });
    if (!response.ok) throw new Error();
    token = (await response.json()).value;
  } catch { throw new Error("GitHub OIDC token acquisition failed"); }
  if (typeof token !== "string" || token.length > 16 * 1024 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) {
    throw new Error("Invalid GitHub OIDC assertion");
  }
  async function send(body) {
    try {
      return await fetchImpl(endpoint, {
        method: "POST",
        body,
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
        headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      });
    } catch { throw new Error("Monitor publication request failed"); }
  }
  let result = await send(body);
  // The deployed v1 collector rejects the entire batch for a new plugin.
  // Only retry the exact previous contract. Keep all evidence in the artifact.
  if (result.status === 400) {
    const paths = publication.checks.filter(row => row.plugin === "paths");
    const previous = publication.checks.filter(row => row.plugin !== "paths");
    const known = new Set(["anchor","anime-list","app-health-core","calorie","domain-inbox",
      "fleet-owner","high-signal","high-signal-native","research-papers","rolepatch","saas-maker",
      "significant-hobbies","starboard","swe-interview-prep","techdata"]);
    if (previous.length && previous.every(row => known.has(row.plugin)) && paths.map(row => row.id).sort().join(",") ===
        "health,host-isolation,initialize,mutation-absence,pagination,representative-read,tools-readonly") {
      const summary = { ...publication.summary, total: previous.length };
      for (const row of paths) summary[row.status]--;
      console.warn("::warning::Collector rejected complete receipt. Retrying previous schema without Paths. See full Paths results in production-monitor-receipt.");
      result = await send(JSON.stringify({ ...publication, checks: previous, summary }));
      publication.summary = summary;
    }
  }
  if (!result.ok) throw new Error("Monitor publication rejected (HTTP " + result.status + ")");
  let acknowledgement;
  try { acknowledgement = await result.json(); } catch { throw new Error("Invalid monitor publication acknowledgement"); }
  if (!record(acknowledgement) || acknowledgement.accepted !== true || !["accepted", "unchanged"].includes(acknowledgement.state)) {
    throw new Error("Invalid monitor publication acknowledgement");
  }
  return publication.summary;
}

export function publicationFailure(error) {
  const status = /^Monitor publication rejected \(HTTP ([45]\d\d)\)$/.exec(error?.message)?.[1];
  return ("MCP monitor publication failed" + (status ? " (HTTP " + status + ")" : ""));
}

async function main() {
  if (process.argv.length !== 3) throw new Error("Monitor receipt path required");
  const content = await readFile(process.argv[2]);
  const summary = await publishMonitor(parseMonitorReceipt(content));
  console.log("Published MCP monitor check counts:", summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // Provider responses and raw exceptions may include credentials or URLs.
    console.error(publicationFailure(error));
    process.exitCode = 1;
  });
}
