// The evidence is CI against committed source with fixtures, never the owner's
// device. Only these reviewed workflow steps can qualify the local adapters.
export const localTargets = [
  ["codevetter", "Codevetter/codevetter", "ci.yml", "Lint, test, and build", "Rust core, CLI, and MCP contracts"],
  ["pace", "HeyPace/pace", "ci.yml", "Router policy regression checks", "Test Pace MCP catalogue over stdio", 1, true],
  ["posttrainllm", "PostTrainLLM/posttrainllm", "ci.yml", "browser (tsc + astro build + unit tests)", "Verify local MCP stdio client", 1, true],
  ["fleet-social", "sass-maker/fleet-social", "ci.yml", "mashup-python", "Run uv run --extra mcp pytest -q"],
  ["free-ai", "sass-maker/saas-maker", "mcp-ci.yml", "check", "Run pnpm check"],
  ["knowledge-base", "sass-maker/knowledge-base", "ci.yml", "quality", "Run pnpm test:coverage", 2],
  ["rolepatch", "Significant-Hobbies/rolepatch", "ci.yml", "ci", "Run pnpm quality"],
  ["app-health", "sass-maker/app-health", "ci.yml", "Fleet owner workspace", "Run pnpm run test:backend:ci"],
  ["anchor", "Significant-Hobbies/anchor", "native-review.yml", "Isolated Mac and iPhone journeys", "Verify shared package"],
  ["meme-lab", "Significant-Hobbies/meme-lab", "ci.yml", "check", "Run pnpm test"],
  ["nutrition-formula-engine", "Significant-Hobbies/nutrition-formula-engine", "ci.yml", "python-tests", "Run uv run --locked --python 3.12 --project mcp python -B -m unittest discover -s mcp -v", 1, true],
  ["daddyrad", "sass-maker/saas-maker", "daddyrad-mcp-ci.yml", "local-mcp", "Run node apps/mcp/local/daddyrad/scripts/check.mjs"],
  ["techdata", "High-Signal-App/techdata", "ci.yml", "check", "Run pnpm run test"],
  ["domain-inbox", "sass-maker/fleet-mail", "ci.yml", "Verify Fleet Mail", "Run pnpm test"],
].map(([projectId, repo, workflow, job, step, stepCount = 1, failureQualifies = false]) =>
  ({ projectId, repo, workflow, job, step, stepCount, failureQualifies }));

const sha = /^[a-f0-9]{40}$/;
const runIdPattern = /^[1-9][0-9]{0,19}$/;
const validSha = value => typeof value === "string" && sha.test(value);
const validRunId = value => typeof value === "string" && runIdPattern.test(value);
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const timestamp = value => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
const apiOrigin = "https://api.github.com";

async function githubJson(path, fetchImpl) {
  try {
    const response = await fetchImpl(apiOrigin + path, {
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "fleet-mcp-ci-qualification" },
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

async function collectTarget(target, checkedAt, readGithub, sourceRefs) {
  const { projectId, repo, workflow, job, step, stepCount, failureQualifies } = target;
  const row = { projectId, repo, workflow, checkedAt, sourceRevision: null, runId: null, runRevision: null, status: "unverified", step: null };
  const base = "/repos/" + repo;
  if (!sourceRefs.has(repo)) sourceRefs.set(repo, readGithub(base + "/git/ref/heads/main"));
  const head = await sourceRefs.get(repo);
  if (!validSha(head?.object?.sha) || head?.ref !== "refs/heads/main") return row;
  row.sourceRevision = head.object.sha;

  const runs = await readGithub(base + "/actions/workflows/" + workflow + "/runs?branch=main&status=completed&per_page=1");
  const run = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs[0] : null;
  if (!positiveInteger(run?.id) || !validSha(run.head_sha) ||
      run.status !== "completed" || run.head_branch !== "main" ||
      typeof run.head_repository?.full_name !== "string" ||
      run.head_repository?.full_name?.toLowerCase() !== repo.toLowerCase() ||
      !["push", "workflow_dispatch", "schedule"].includes(run.event)) return row;
  row.runId = String(run.id);
  row.runRevision = run.head_sha;
  if (row.sourceRevision !== row.runRevision) {
    row.status = "stale";
    return row;
  }
  if (!positiveInteger(run.run_attempt)) return row;

  const jobs = await readGithub(base + "/actions/runs/" + row.runId + "/attempts/" + run.run_attempt + "/jobs?per_page=100");
  if (!Array.isArray(jobs?.jobs) || jobs.total_count !== jobs.jobs.length || jobs.total_count > 100) return row;
  const matches = jobs.jobs.filter(candidate => candidate?.name === job);
  if (matches.length !== 1 || matches[0].status !== "completed" || !Array.isArray(matches[0].steps)) return row;
  const steps = matches[0].steps.filter(candidate => candidate?.name === step);
  if (steps.length !== stepCount || steps.some(candidate => candidate.status !== "completed" ||
      !["success", "failure"].includes(candidate.conclusion))) return row;
  if (steps.every(candidate => candidate.conclusion === "success")) {
    row.status = "passed";
  } else if (failureQualifies) {
    // An aggregate build/test failure may precede the MCP fixtures. Dedicated
    // MCP steps alone can establish a failed source qualification.
    row.status = "failed";
  } else {
    return row;
  }
  row.step = step;
  return row;
}

export async function collectLocalQualification({ fetchImpl = fetch, checkedAt = new Date().toISOString() } = {}) {
  const readGithub = path => githubJson(path, fetchImpl);
  const sourceRefs = new Map();
  const rows = [];
  // At most 13 distinct main refs + 14 workflow runs + 14 job lists.
  // Four concurrent adapters, no retries, pagination, credentials, or logs.
  for (let offset = 0; offset < localTargets.length; offset += 4) {
    rows.push(...await Promise.all(localTargets.slice(offset, offset + 4)
      .map(target => collectTarget(target, checkedAt, readGithub, sourceRefs))));
  }
  return rows;
}

export function redactLocalQualification(rows) {
  if (!Array.isArray(rows) || rows.length !== localTargets.length) throw new Error("Invalid local MCP qualification");
  const targets = new Map(localTargets.map(target => [target.projectId, target]));
  return rows.map(row => {
    const target = targets.get(row?.projectId);
    if (!target || row.repo !== target.repo || row.workflow !== target.workflow ||
        !timestamp(row.checkedAt) ||
        !(row.sourceRevision === null || validSha(row.sourceRevision)) ||
        !(row.runRevision === null || validSha(row.runRevision)) ||
        !(row.runId === null || validRunId(row.runId)) ||
        (row.runId === null) !== (row.runRevision === null) ||
        !["passed", "failed", "stale", "unverified"].includes(row.status)) {
      throw new Error("Invalid local MCP qualification row");
    }
    targets.delete(row.projectId);
    const exactRevision = row.sourceRevision !== null && row.sourceRevision === row.runRevision;
    const differentRevision = row.sourceRevision !== null && row.runRevision !== null && !exactRevision;
    if (["passed", "failed"].includes(row.status)) {
      if (!exactRevision || row.step !== target.step ||
          (row.status === "failed" && !target.failureQualifies)) throw new Error("Invalid qualified MCP evidence");
    } else if (row.step !== null || (row.status === "stale") !== differentRevision) {
      throw new Error("Invalid unqualified MCP evidence");
    }
    const { projectId, repo, workflow, checkedAt, sourceRevision, runId, runRevision, status, step } = row;
    return { projectId, repo, workflow, checkedAt, sourceRevision, runId, runRevision, status, step };
  });
}
