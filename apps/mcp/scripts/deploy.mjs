#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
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

const releaseRepository = 'sass-maker/saas-maker';

function verifyReleaseOrigin() {
  const url = run('git', ['remote', 'get-url', 'origin']);
  const slug = /^(?:git@github\.com:|https:\/\/github\.com\/)([^/]+\/[^/]+)$/u.exec(url)?.[1].replace(/\.git$/, '').toLowerCase();
  if (slug !== releaseRepository) fail('origin must identify the canonical Sass Maker GitHub repository');
}

function verifyGitState(exactRunId) {
  const branch = run('git', ['branch', '--show-current']);
  if (branch !== 'main' && (branch || !exactRunId)) {
    fail(`current branch is ${branch || 'DETACHED'}, expected main or an exact linked main checkout with --ci-run-id`);
  }
  if (run('git', ['status', '--porcelain', '--untracked-files=all'])) fail('working tree is dirty');

  verifyReleaseOrigin();
  run('git', ['fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main']);
  if (!branch) {
    const [gitDir, commonDir] = run('git', ['rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir']).split('\n');
    if (!gitDir || !commonDir || gitDir === commonDir ||
        run('git', ['rev-parse', 'HEAD']) !== run('git', ['rev-parse', 'refs/remotes/origin/main'])) {
      fail('detached checkout is not a linked worktree at the exact refreshed origin/main');
    }
    return;
  }
  const upstream = run('git', [
    'rev-parse',
    '--symbolic-full-name',
    '@{u}',
  ]);
  if (upstream !== 'refs/remotes/origin/main') fail('main must track origin/main');
  const [behind, ahead] = run('git', [
    'rev-list',
    '--left-right',
    '--count',
    `${upstream}...HEAD`,
  ]).split(/\s+/).map(Number);
  if (behind !== 0 || ahead !== 0) {
    fail(`branch is not synced with origin/main: ahead ${ahead}, behind ${behind}`);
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
const ownerFlag = 'MCP_ENABLED_FLEET_OWNER_READ';
const ownerDomain = 'mcp.sassmaker.com';
const ownerService = {
  binding: 'FLEET_OWNER_MCP',
  service: 'app-health-fleet-owner',
  entrypoint: 'FleetOwnerMcp',
};
const ownerCompatibilityFlags = ['enable_request_signal', 'enable_abortsignal_rpc'];

function readWranglerMetadata(...args) {
  try {
    // Both commands and the upload use the same pinned Wrangler, cwd, and Worker configuration.
    return JSON.parse(run('pnpm', ['exec', 'wrangler', ...args, '--json']));
  } catch {
    // Never surface the CLI's stdout/stderr; version metadata includes other bindings.
    fail('could not read active Worker metadata to preserve gateway activation and the public Food source');
  }
}

function activeVersionId() {
  const deployment = readWranglerMetadata('deployments', 'status');
  const versions = deployment?.versions;
  if (!Array.isArray(versions) || versions.length !== 1 || versions[0]?.percentage !== 100 ||
      typeof versions[0].version_id !== 'string' || !versionIdPattern.test(versions[0].version_id)) {
    fail('cannot preserve gateway activation or Food source without one identifiable 100% active version');
  }

  return versions[0].version_id;
}

function activeGatewayState() {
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
  const flags = bindings.filter(binding => binding.name === ownerFlag);
  const services = bindings.filter(binding => binding.name === ownerService.binding);
  const compatibilityFlags = version.resources?.script_runtime?.compatibility_flags;
  const ownerRead = flags.length > 0 || services.length > 0;
  if (ownerRead && (flags.length !== 1 || flags[0].type !== 'plain_text' || flags[0].text !== '1' ||
      services.length !== 1 || services[0].type !== 'service' || services[0].service !== ownerService.service ||
      services[0].entrypoint !== ownerService.entrypoint || services[0].environment !== 'production' ||
      !Array.isArray(compatibilityFlags) || !ownerCompatibilityFlags.every(flag => compatibilityFlags.includes(flag)))) {
    fail('active version has invalid or ambiguous Fleet owner MCP activation');
  }
  // Versions predating the selector used the original Food API.
  return { id, foodSource: food[0]?.text ?? 'food', ownerRead, compatibilityFlags,
    secretNames: bindings.filter(binding => binding.type === 'secret_text').map(binding => binding.name) };
}

function baseConfig() {
  const config = JSON.parse(readFileSync(join(root, 'wrangler.jsonc'), 'utf8'));
  if (Object.hasOwn(config.vars ?? {}, ownerFlag) ||
      config.services?.some(service => service.binding === ownerService.binding) ||
      config.routes?.some(route => route.pattern === ownerDomain)) {
    fail('tracked gateway configuration must leave Fleet owner MCP activation to the deploy command');
  }
  return config;
}

function activatedConfig(config, active, foodSource) {
  const compatibilityFlags = [...new Set([...config.compatibility_flags, ...ownerCompatibilityFlags])];
  if (!Array.isArray(active.compatibilityFlags) ||
      !active.compatibilityFlags.every(flag => compatibilityFlags.includes(flag))) {
    fail('cannot preserve active gateway compatibility flags in Fleet owner MCP configuration');
  }
  const required = [...new Set([...config.secrets.required, ...active.secretNames])];
  return { ...config, main: resolve(root, config.main), $schema: undefined,
    compatibility_flags: compatibilityFlags, keep_vars: true,
    vars: { ...config.vars, [foodBinding]: foodSource, [ownerFlag]: '1' },
    services: [...(config.services ?? []), ownerService],
    routes: [...config.routes, { pattern: ownerDomain, custom_domain: true }],
    secrets: { ...config.secrets, required },
  };
}

function verifyCompanionReleaseConfig(configPath) {
  let expected;
  let rows;
  try {
    const config = JSON.parse(readFileSync(join(root, configPath), 'utf8'));
    const observability = config.observability;
    // CloudKit credentials appear in Apple request URLs. Disabling all three
    // controls prevents collection, including when the provider normalizes
    // the disabled invocation-log preference to its irrelevant default.
    if (observability?.enabled !== false || observability.logs?.enabled !== false ||
        observability.traces?.enabled !== false) {
      fail('private iCloud companion observability, logs, and traces must be disabled');
    }
    const bindings = config.d1_databases?.filter(binding => binding.binding === 'ICLOUD_DB') ?? [];
    if (bindings.length !== 1 || typeof bindings[0].migrations_dir !== 'string') throw new Error('missing migration binding');
    expected = readdirSync(resolve(root, dirname(configPath), bindings[0].migrations_dir), { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.endsWith('.sql')).map(entry => entry.name).sort();
    if (expected.length === 0) throw new Error('missing migration files');
    const result = JSON.parse(run('pnpm', ['exec', 'wrangler', 'd1', 'execute', 'ICLOUD_DB', '--remote', '--json',
      '--config', configPath, '--command', 'SELECT name FROM d1_migrations ORDER BY name']));
    if (!Array.isArray(result) || result.length !== 1 || result[0].success !== true || !Array.isArray(result[0].results) ||
        !result[0].results.every(row => typeof row.name === 'string')) throw new Error('invalid migration report');
    rows = result[0].results.map(row => row.name);
    if (new Set(rows).size !== rows.length) throw new Error('duplicate migration report');
  } catch {
    fail('could not verify the companion D1 migration history');
  }
  const applied = new Set(rows);
  const pending = expected.filter(name => !applied.has(name));
  if (pending.length > 0) fail(`apply pending companion D1 migrations before deployment: ${pending.join(', ')}`);
}

const inputs = process.argv.slice(2);
if (inputs[0] === '--') inputs.shift();
let runId;
let foodSource;
let enableOwnerRead;
let privateICloud;
for (let i = 0; i < inputs.length; i += 2) {
  const flag = inputs[i];
  const value = inputs[i + 1];
  if (flag === '--ci-run-id' && !runId && /^[1-9][0-9]{0,18}$/u.test(value)) runId = value;
  else if (flag === '--food-source' && !foodSource && knownFoodSources.includes(value)) foodSource = value;
  else if (flag === '--fleet-owner-read' && !enableOwnerRead && value === 'enable') enableOwnerRead = true;
  else if (flag === '--private-icloud' && !privateICloud && ['anchor', 'calorie'].includes(value)) privateICloud = value;
  else fail('expected --ci-run-id followed by a GitHub Actions run ID, --food-source techdata or food, --fleet-owner-read enable, or --private-icloud anchor or calorie, each at most once');
}

if (privateICloud && (foodSource || enableOwnerRead)) fail('private iCloud deploy cannot modify the gateway');
verifyGitState(runId);
try {
  run('gh', ['auth', 'status']);
} catch {
  fail('gh is not authenticated');
}

const sha = run('git', ['rev-parse', 'HEAD']);
if (runId) verifyExactRun(releaseRepository, sha, runId);
else verifyCi(releaseRepository, sha);
if (privateICloud) {
  const configPath = `private-icloud/wrangler.${privateICloud}.jsonc`;
  verifyCompanionReleaseConfig(configPath);
  verifyGitState(runId);
  if (run('git', ['rev-parse', 'HEAD']) !== sha) fail('source changed after exact main CI was verified');
  const result = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--tag', sha, '--strict', '--config', configPath],
    { cwd: root, env: process.env, stdio: 'inherit' });
  if (result.error) fail(result.error.message);
  if (result.status !== 0) fail('private iCloud Worker upload failed');
  process.exit(0);
}
const active = activeGatewayState();
const source = foodSource ?? active.foodSource;
const config = baseConfig();
const ownerRead = enableOwnerRead || active.ownerRead;
const releaseConfig = ownerRead ? activatedConfig(config, active, source) : undefined;
if (foodSource === 'techdata') {
  try {
    run('pnpm', ['run', 'verify:food-source', 'candidate'], { stdio: 'pipe' });
  } catch {
    fail('candidate Food tools could not verify the live TechData source; traffic was kept on its current version');
  }
}

verifyGitState(runId);
if (run('git', ['rev-parse', 'HEAD']) !== sha) fail('source changed after exact main CI was verified');
if (activeVersionId() !== active.id) fail('active Worker version changed while resolving gateway deployment configuration');
let result;
if (releaseConfig) {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-owner-mcp-release-'));
  const path = join(directory, 'wrangler.json');
  try {
    writeFileSync(path, JSON.stringify(releaseConfig), { mode: 0o600, flag: 'wx' });
    result = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--tag', sha, '--strict', '--config', path],
      { cwd: root, env: process.env, stdio: 'inherit' });
  } finally {
    // Wrangler creates its own .wrangler scratch tree beside the temporary config.
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch (error) {
      console.warn(`deploy cleanup warning: could not remove ${directory} (${error.code ?? 'unknown error'})`);
    }
  }
} else {
  result = spawnSync('pnpm', ['exec', 'wrangler', 'deploy', '--tag', sha, '--var', `${foodBinding}:${source}`],
    { cwd: root, env: process.env, stdio: 'inherit' });
}
if (result.error) fail(result.error.message);
if (result.status !== 0) {
  console.error(`deploy blocked: pnpm exec wrangler deploy exited with status ${result.status}`);
  process.exit(Number.isInteger(result.status) && result.status > 0 ? result.status : 1);
}
