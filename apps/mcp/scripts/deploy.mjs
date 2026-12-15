#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fail(message) {
  console.error(`deploy blocked: ${message}`);
  process.exit(1);
}

function githubSlug() {
  const url = run('git', ['remote', 'get-url', 'origin']);
  if (url.startsWith('git@github.com:')) {
    return url.slice('git@github.com:'.length).replace(/\.git$/, '');
  }
  if (url.startsWith('https://github.com/')) {
    return url.slice('https://github.com/'.length).replace(/\.git$/, '');
  }
  fail(`origin remote is not a GitHub URL: ${url}`);
}

function verifyGitState() {
  const branch = run('git', ['branch', '--show-current']);
  if (branch !== 'main') fail(`current branch is ${branch || 'DETACHED'}, expected main`);
  if (run('git', ['status', '--porcelain'])) fail('working tree is dirty');

  run('git', ['fetch', '--quiet', 'origin']);
  const upstream = run('git', [
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{u}',
  ]);
  const [behind, ahead] = run('git', [
    'rev-list',
    '--left-right',
    '--count',
    `${upstream}...HEAD`,
  ]).split(/\s+/).map(Number);
  if (behind !== 0 || ahead !== 0) {
    fail(`branch is not synced with ${upstream}: ahead ${ahead}, behind ${behind}`);
  }
}

function verifyExactRun(slug, sha, runId) {
  let details;
  try {
    details = JSON.parse(run('gh', ['api', `repos/${slug}/actions/runs/${runId}`]));
  } catch {
    fail(`could not read GitHub Actions run ${runId}`);
  }
  const expectedRepo = slug.toLowerCase();
  const eligible =
    String(details?.id) === runId &&
    String(details.repository?.full_name ?? '').toLowerCase() === expectedRepo &&
    String(details.head_repository?.full_name ?? '').toLowerCase() === expectedRepo &&
    details.path === '.github/workflows/mcp-ci.yml' &&
    details.head_branch === 'main' &&
    details.head_sha === sha &&
    ['push', 'workflow_dispatch'].includes(details.event) &&
    details.status === 'completed' &&
    details.conclusion === 'success';
  if (!eligible) fail(`run ${runId} is not a successful mcp-ci.yml run for ${sha} on ${slug}:main`);
}

function verifyCi(slug, sha) {
  let runs;
  try {
    runs = JSON.parse(run('gh', [
      'run',
      'list',
      '-R',
      slug,
      '--workflow',
      'mcp-ci.yml',
      '--branch',
      'main',
      '--limit',
      '20',
      '--json',
      'status,conclusion,headSha,url',
    ]));
  } catch {
    fail('could not read mcp-ci.yml runs from GitHub');
  }
  const successful = runs.find((candidate) =>
    candidate.status === 'completed'
    && candidate.conclusion === 'success'
    && candidate.headSha === sha);
  if (!successful) fail(`no successful mcp-ci.yml run found for ${sha}`);
}

const foodBinding = 'TECHDATA_FOOD_SOURCE';
const knownFoodSources = ['techdata', 'food'];
const versionIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function readWranglerMetadata(...args) {
  try {
    // Both commands and the upload use the same pinned Wrangler, cwd, and Worker configuration.
    return JSON.parse(run('pnpm', ['exec', 'wrangler', ...args, '--json']));
  } catch {
    // Never surface the CLI's stdout/stderr; version metadata includes other bindings.
    fail('could not read active Worker metadata to preserve the public Food source');
  }
}

function activeVersionId() {
  const deployment = readWranglerMetadata('deployments', 'status');
  const versions = deployment?.versions;
  if (!Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100 ||
      typeof versions[0].version_id !== 'string' || !versionIdPattern.test(versions[0].version_id)) {
    fail('cannot preserve Food source without one identifiable 100% active version');
  }

  return versions[0].version_id;
}

function activeFoodSource() {
  const id = activeVersionId();
  const version = readWranglerMetadata('versions', 'view', id);
  const bindings = version?.resources?.bindings;
  if (version?.id !== id || !Array.isArray(bindings) ||
      !bindings.every(binding => typeof binding?.name === 'string' && binding.name.trim() &&
        typeof binding.type === 'string' && binding.type.trim())) {
    fail('cannot verify the active version identity or its binding inventory');
  }

  const food = bindings.filter(binding => binding.name === foodBinding);
  if (food.length > 1 || (food.length === 1 &&
      (food[0].type !== 'plain_text' || !knownFoodSources.includes(food[0].text)))) {
    fail('active version has an invalid or ambiguous public Food source');
  }
  if (activeVersionId() !== id) fail('active Worker version changed while resolving the Food source');
  // Versions predating the selector used the original Food API.
  return food[0]?.text ?? 'food';
}

const inputs = process.argv.slice(2);
if (inputs[0] === '--') inputs.shift();
let runId;
let foodSource;
for (let i = 0; i < inputs.length; i += 2) {
  const flag = inputs[i];
  const value = inputs[i + 1];
  if (flag === '--ci-run-id' && !runId && /^[1-9][0-9]{0,18}$/u.test(value)) runId = value;
  else if (flag === '--food-source' && !foodSource && knownFoodSources.includes(value)) foodSource = value;
  else fail('expected --ci-run-id followed by a GitHub Actions run ID or --food-source techdata or food, each at most once');
}

verifyGitState();
try {
  run('gh', ['auth', 'status']);
} catch {
  fail('gh is not authenticated');
}

const sha = run('git', ['rev-parse', 'HEAD']);
const slug = githubSlug();
if (runId) verifyExactRun(slug, sha, runId);
else verifyCi(slug, sha);
const source = foodSource ?? activeFoodSource();
if (foodSource === 'techdata') {
  try {
    run('pnpm', ['run', 'verify:food-source', 'candidate'], { stdio: 'pipe' });
  } catch {
    fail('candidate Food tools could not verify the live TechData source; traffic was kept on its current version');
  }
}

const result = spawnSync(
  'pnpm',
  ['exec', 'wrangler', 'deploy', '--tag', sha, '--var', `${foodBinding}:${source}`],
  { cwd: root, env: process.env, stdio: 'inherit' },
);
if (result.error) fail(result.error.message);
if (result.status !== 0) fail(`pnpm exec wrangler deploy exited with status ${result.status}`);
