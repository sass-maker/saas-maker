import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const deploy = fileURLToPath(new URL('deploy.mjs', import.meta.url));
const sha = 'a'.repeat(40);
const versionId = 'abababab-1111-4222-8333-0123456789ab';
const deployment = { versions: [{ version_id: versionId, percentage: 100 }] };
const metadata = { id: versionId, resources: { bindings: [] } };
const selector = { name: 'TECHDATA_FOOD_SOURCE', type: 'plain_text', text: 'techdata' };
const ownerSelector = { name: 'MCP_ENABLED_FLEET_OWNER_READ', type: 'plain_text', text: '1' };
const ownerService = { name: 'FLEET_OWNER_MCP', type: 'service', service: 'app-health-fleet-owner', entrypoint: 'FleetOwnerMcp', environment: 'production' };
const baseFlags = ['nodejs_compat', 'global_fetch_strictly_public'];
const ownerFlags = [...baseFlags, 'enable_request_signal', 'enable_abortsignal_rpc'];
const existingSecrets = ['SETLINE_MCP_TOKEN', 'AUTH0_ISSUER', 'AUTH0_OWNER_USER_ID', 'ANIME_LIST_MCP_TOKEN'];
const secretBindings = existingSecrets.map(name => ({ name, type: 'secret_text' }));
const versionWith = (bindings, compatibility_flags = baseFlags) => ({
  id: versionId, resources: { bindings, script_runtime: { compatibility_flags } },
});
const stub = `#!${process.execPath}
const { appendFileSync, mkdirSync, readFileSync, readdirSync } = require('node:fs');
const { basename, dirname, join } = require('node:path');
const tool = basename(process.argv[1]);
const args = process.argv.slice(2);
const scenario = process.env.MCP_DEPLOY_SCENARIO;
const config = args.includes('--config') ? JSON.parse(readFileSync(args[args.indexOf('--config') + 1], 'utf8')) : undefined;
appendFileSync(process.env.MCP_DEPLOY_CAPTURE, JSON.stringify({tool,args,cwd:process.cwd(),config}) + '\\n');
if (tool === 'git') {
  const key = args.join(' ');
  const calls = readFileSync(process.env.MCP_DEPLOY_CAPTURE, 'utf8').trim().split('\\n').map(JSON.parse);
  const count = calls.filter(call => call.tool === 'git' && call.args.join(' ') === key).length;
  if (key === 'branch --show-current') process.stdout.write(scenario === 'branch' ? 'feature' : scenario.startsWith('detached') ? '' : 'main');
  else if (key === 'status --porcelain --untracked-files=all') process.stdout.write(scenario === 'dirty' ? ' M unrelated-root-file' : '');
  else if (key === 'rev-parse --symbolic-full-name @{u}') process.stdout.write(scenario === 'wrong-upstream' ? 'refs/remotes/origin/feature' : 'refs/remotes/origin/main');
  else if (key === 'rev-list --left-right --count refs/remotes/origin/main...HEAD') process.stdout.write(scenario === 'unsynced' ? '1 0' : '0 0');
  else if (key === 'rev-parse --path-format=absolute --git-dir --git-common-dir') process.stdout.write(scenario === 'detached-primary' ? '/repo/.git\\n/repo/.git' : '/repo/.git/worktrees/linked\\n/repo/.git');
  else if (key === 'rev-parse HEAD') process.stdout.write(scenario === 'source-changed' && count > 1 ? 'b'.repeat(40) : '${sha}');
  else if (key === 'rev-parse refs/remotes/origin/main') process.stdout.write(scenario === 'detached-stale' || (scenario === 'detached-stale-after-ci' && count > 1) ? 'b'.repeat(40) : '${sha}');
  else if (key === 'remote get-url origin') process.stdout.write(scenario === 'detached-matching-fork' ? 'https://github.com/fork/saas-maker.git' : 'https://github.com/sass-maker/saas-maker.git');
  else if (key !== 'fetch --quiet origin +refs/heads/main:refs/remotes/origin/main') process.exit(90);
} else if (tool === 'gh') {
  if (args[0] === 'auth') process.exit(scenario === 'unauthenticated' ? 1 : 0);
  if (args[0] === 'api') {
    const repo = scenario === 'detached-matching-fork' ? 'fork/saas-maker' : 'sass-maker/saas-maker';
    if (args[1] !== 'repos/' + repo + '/actions/runs/12345678901') process.exit(92);
    if (scenario === 'exact-missing') process.exit(1);
    process.stdout.write(JSON.stringify({
      id: scenario === 'exact-wrong-id' ? 12345678902 : 12345678901,
      repository: {full_name: scenario === 'exact-wrong-repo' ? 'another/saas-maker' : repo},
      head_repository: {full_name: scenario === 'exact-fork' ? 'fork/saas-maker' : repo},
      path: scenario === 'exact-wrong-workflow' ? '.github/workflows/ci.yml' : '.github/workflows/mcp-ci.yml',
      head_branch: scenario === 'exact-wrong-branch' ? 'feature' : 'main',
      head_sha: scenario === 'exact-stale-ci' ? 'b'.repeat(40) : '${sha}',
      event: scenario === 'exact-pr' ? 'pull_request' : 'workflow_dispatch',
      status: scenario === 'exact-pending' ? 'in_progress' : 'completed',
      conclusion: scenario === 'exact-failed' ? 'failure' : 'success',
    }));
    process.exit(0);
  }
  if (args[0] !== 'run' || args[1] !== 'list') process.exit(91);
  if (args[args.indexOf('--workflow') + 1] !== 'mcp-ci.yml') process.exit(92);
  if (args[args.indexOf('-R') + 1] !== 'sass-maker/saas-maker') process.exit(93);
  const headSha = scenario === 'stale-ci' ? 'b'.repeat(40) : '${sha}';
  const conclusion = scenario === 'failed-ci' ? 'failure' : 'success';
  process.stdout.write(JSON.stringify([{status:'completed',conclusion,headSha,url:'https://example.invalid/run'}]));
} else if (tool === 'pnpm') {
  const data = JSON.parse(process.env.MCP_DEPLOY_METADATA);
  const command = args.join(' ');
  if (command === 'exec wrangler deployments status --json') {
    const count = readFileSync(process.env.MCP_DEPLOY_CAPTURE, 'utf8').trim().split('\\n').map(JSON.parse)
      .filter(call => call.args.join(' ') === command).length;
    process.stdout.write(JSON.stringify(count === 1 ? data.deployment : data.secondDeployment));
  } else if (command === 'exec wrangler versions view ${versionId} --json') {
    if (scenario === 'metadata-error') {
      process.stderr.write('PRIVATE_METADATA_CANARY');
      process.exit(1);
    }
    process.stdout.write(scenario === 'malformed-json' ? 'PRIVATE_METADATA_CANARY' : JSON.stringify(data.version));
  } else if (args.slice(0, 5).join(' ') === 'exec wrangler d1 execute ICLOUD_DB') {
    if (scenario === 'migration-unavailable') {
      process.stderr.write('PRIVATE_MIGRATION_DIAGNOSTIC_CANARY');
      process.exit(1);
    }
    if (scenario === 'migration-malformed') {
      process.stdout.write('PRIVATE_MIGRATION_DIAGNOSTIC_CANARY');
      process.exit(0);
    }
    const migrationDirectory = join(dirname(args[args.indexOf('--config') + 1]), config.d1_databases.find(db => db.binding === 'ICLOUD_DB').migrations_dir);
    const names = readdirSync(migrationDirectory).filter(name => name.endsWith('.sql')).sort();
    if (scenario === 'migration-pending') names.pop();
    process.stdout.write(JSON.stringify([{ success:true, results:names.map(name => ({ name })) }]));
  } else if (command === 'run verify:food-source candidate') {
    process.exit(scenario === 'unready-techdata' ? 1 : 0);
  } else if (args.slice(0,3).join(' ') === 'exec wrangler deploy') {
    if (config) mkdirSync(join(dirname(args[args.indexOf('--config') + 1]), '.wrangler', 'tmp'), {recursive:true});
    process.exit(scenario === 'upload-failed' ? 1 : scenario === 'owner-upload-failed' ? 7 : 0);
  } else process.exit(95);
} else process.exit(94);
`;

async function attempt(t, scenario, args = [], responses = {}, deployPath = deploy) {
  const scratch = await mkdtemp(join(tmpdir(), 'mcp-deploy-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const cleanupHook = join(scratch, 'cleanup-failure.cjs');
  if (scenario === 'cleanup-failed') {
    await writeFile(cleanupHook, `const fs = require('node:fs');
const { basename } = require('node:path');
const original = fs.rmSync;
fs.rmSync = (path, options) => {
  if (basename(path).startsWith('fleet-owner-mcp-release-')) {
    throw Object.assign(new Error('simulated cleanup failure'), { code: 'EACCES' });
  }
  return original(path, options);
};
require('node:module').syncBuiltinESMExports();`);
  }
  const capture = join(scratch, 'calls.jsonl');
  await writeFile(capture, '');
  for (const name of ['git', 'gh', 'pnpm']) {
    await writeFile(join(scratch, name), stub, { mode: 0o755 });
  }
  const result = spawnSync(process.execPath, [deployPath, ...args], {
    cwd: tmpdir(),
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${scratch}${delimiter}${process.env.PATH}`,
      TMPDIR: scratch,
      MCP_DEPLOY_SCENARIO: scenario,
      MCP_DEPLOY_METADATA: JSON.stringify({ deployment, version: metadata, secondDeployment: deployment, ...responses }),
      MCP_DEPLOY_CAPTURE: capture,
      ...(scenario === 'cleanup-failed' ? { NODE_OPTIONS: `--require=${JSON.stringify(cleanupHook)}` } : {}),
    },
  });
  assert.ifError(result.error);
  const captured = await readFile(capture, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const calls = captured.trim().split('\n').filter(Boolean).map(JSON.parse);
  return { ...result, calls };
}

test('deploy uses SaaS Maker exact-head MCP CI and uploads from the locked child', async (t) => {
  const result = await attempt(t, 'success');
  assert.equal(result.status, 0, result.stderr);
  const commands = result.calls.filter(call => call.tool === 'pnpm');
  assert.deepEqual(commands.map(call => call.args), [
    ['exec', 'wrangler', 'deployments', 'status', '--json'],
    ['exec', 'wrangler', 'versions', 'view', versionId, '--json'],
    ['exec', 'wrangler', 'deployments', 'status', '--json'],
    ['exec', 'wrangler', 'deploy', '--tag', sha, '--var', 'TECHDATA_FOOD_SOURCE:food'],
  ]);
  const upload = commands.at(-1);
  assert.equal(upload?.cwd, root.replace(/\/$/u, ''));
});

for (const [scenario, reason] of [
  ['branch', /expected main/u],
  ['dirty', /working tree is dirty/u],
  ['unsynced', /not synced with origin\/main/u],
  ['wrong-upstream', /main must track origin\/main/u],
  ['unauthenticated', /gh is not authenticated/u],
  ['stale-ci', /no successful mcp-ci.yml run/u],
  ['failed-ci', /no successful mcp-ci.yml run/u],
]) {
  test(`deploy blocks ${scenario} before any Worker upload`, async (t) => {
    const result = await attempt(t, scenario);
    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.equal(result.calls.some((call) => call.tool === 'pnpm'), false);
  });
}

test('deploy reports a failed Worker upload', async (t) => {
  const result = await attempt(t, 'upload-failed');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /wrangler deploy exited with status 1/u);
});

const exactRunArgs = ['--ci-run-id', '12345678901'];

test('deploy can release the Anchor private iCloud Worker without changing the gateway', async t => {
  const result = await attempt(t, 'exact-success', ['--', ...exactRunArgs, '--private-icloud', 'anchor']);
  assert.equal(result.status, 0, result.stderr);
  const commands = result.calls.filter(call => call.tool === 'pnpm');
  assert.deepEqual(commands.map(call => call.args), [
    ['exec', 'wrangler', 'd1', 'execute', 'ICLOUD_DB', '--remote', '--json', '--config', 'private-icloud/wrangler.anchor.jsonc', '--command', 'SELECT name FROM d1_migrations ORDER BY name'],
    ['exec', 'wrangler', 'deploy', '--tag', sha, '--strict', '--config', 'private-icloud/wrangler.anchor.jsonc'],
  ]);
  assert.equal(commands[0].config.name, 'anchor-icloud-mcp');
  assert.equal(commands[0].config.vars.ANCHOR_HOSTED_JOURNAL_ENABLED, 'qualification');
  assert.deepEqual(commands[0].config.services, [{
    binding: 'ANCHOR_HOSTED_JOURNAL',
    service: 'anchor-hosted-journal',
    entrypoint: 'AnchorHostedJournalEntrypoint',
  }, {
    binding: 'ANCHOR_LEGACY_FENCE',
    service: 'personal-platform',
    entrypoint: 'AnchorLegacyFenceEntrypoint',
  }]);
  assert.equal(commands[0].config.vars.ICLOUD_DEVICE_RENEWAL_ENABLED, 'qualification');
  assert.equal(commands[0].config.vars.ICLOUD_EXECUTION_JOBS_ENABLED, 'qualification');
  assert.equal(commands[0].config.vars.ICLOUD_EXECUTION_IDENTITY_ENDPOINT, 'current');
  assert.ok(commands[0].config.secrets.required.includes('ICLOUD_NATIVE_API_TOKEN'));
  assert.equal(commands[0].config.observability.enabled, false);
  assert.equal(commands[0].config.observability.logs.enabled, false);
  assert.equal(commands[0].config.observability.traces.enabled, false);
});

test('deploy can release the Calorie private iCloud Worker without changing the gateway', async t => {
  const result = await attempt(t, 'exact-success', ['--', ...exactRunArgs, '--private-icloud', 'calorie']);
  assert.equal(result.status, 0, result.stderr);
  const commands = result.calls.filter(call => call.tool === 'pnpm');
  assert.deepEqual(commands.map(call => call.args), [
    ['exec', 'wrangler', 'd1', 'execute', 'ICLOUD_DB', '--remote', '--json', '--config', 'private-icloud/wrangler.calorie.jsonc', '--command', 'SELECT name FROM d1_migrations ORDER BY name'],
    ['exec', 'wrangler', 'deploy', '--tag', sha, '--strict', '--config', 'private-icloud/wrangler.calorie.jsonc'],
  ]);
  assert.equal(commands[0].config.name, 'calorie-icloud-mcp');
  assert.equal(commands[0].config.vars.CALORIE_HOSTED_JOURNAL_ENABLED, 'qualification');
  assert.deepEqual(commands[0].config.services, [{
    binding: 'CALORIE_HOSTED_JOURNAL',
    service: 'calorie-hosted-journal',
    entrypoint: 'CalorieHostedJournalEntrypoint',
  }]);
  assert.equal(commands[0].config.vars.ICLOUD_WRITES_ENABLED, 'qualification');
  assert.equal(commands[0].config.vars.ICLOUD_DEVICE_RENEWAL_ENABLED, 'qualification');
  assert.equal(commands[0].config.vars.ICLOUD_EXECUTION_JOBS_ENABLED, 'qualification');
  assert.equal(commands[0].config.vars.ICLOUD_EXECUTION_IDENTITY_ENDPOINT, 'current');
  assert.ok(commands[0].config.secrets.required.includes('ICLOUD_NATIVE_API_TOKEN'));
  assert.equal(commands[0].config.observability.enabled, false);
  assert.equal(commands[0].config.observability.logs.enabled, false);
  assert.equal(commands[0].config.observability.traces.enabled, false);
  assert.equal(commands[0].config.observability.logs.invocation_logs, undefined);
});

for (const [scenario, message] of [
  ['migration-pending', /apply pending companion D1 migrations before deployment/u],
  ['migration-unavailable', /could not verify the companion D1 migration history/u],
  ['migration-malformed', /could not verify the companion D1 migration history/u],
]) {
  test(`companion deploy blocks ${scenario} before uploading source`, async t => {
    const result = await attempt(t, scenario, ['--', ...exactRunArgs, '--private-icloud', 'calorie']);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, message);
    assert.ok(!result.stderr.includes('PRIVATE_MIGRATION_DIAGNOSTIC_CANARY'));
    assert.equal(result.calls.filter(call => call.tool === 'pnpm' && call.args.slice(0, 3).join(' ') === 'exec wrangler deploy').length, 0);
  });
}

test('private iCloud deployment requires every logging and tracing switch disabled', async t => {
  const fixture = await mkdtemp(join(tmpdir(), 'mcp-companion-logging-guard-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  await mkdir(join(fixture, 'scripts'), { recursive: true });
  await mkdir(join(fixture, 'private-icloud'), { recursive: true });
  const deployPath = join(fixture, 'scripts/deploy.mjs');
  await copyFile(deploy, deployPath);
  const original = JSON.parse(await readFile(join(root, 'private-icloud/wrangler.calorie.jsonc'), 'utf8'));
  for (const toggle of ['enabled', 'logs', 'traces']) {
    const config = structuredClone(original);
    if (toggle === 'enabled') config.observability.enabled = true;
    else config.observability[toggle].enabled = true;
    await writeFile(join(fixture, 'private-icloud/wrangler.calorie.jsonc'), JSON.stringify(config));
    const result = await attempt(t, 'exact-success', ['--', ...exactRunArgs, '--private-icloud', 'calorie'], {}, deployPath);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /private iCloud companion observability, logs, and traces must be disabled/u);
    assert.equal(result.calls.some(call => call.tool === 'pnpm'), false);
  }
});

test('rejects a simultaneous companion and gateway configuration change', async t => {
  const result = await attempt(t, 'success', ['--private-icloud', 'anchor', '--food-source', 'food']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /cannot modify the gateway/u);
  assert.equal(result.calls.some(call => call.tool === 'pnpm'), false);
});


test('deploy can verify a successful exact main MCP workflow run directly', async (t) => {
  const result = await attempt(t, 'exact-success', ['--', ...exactRunArgs]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.some((call) => call.tool === 'gh' && call.args[0] === 'api'), true);
  assert.equal(result.calls.some((call) => call.tool === 'gh' && call.args[0] === 'run'), false);
  assert.deepEqual(result.calls.at(-1)?.args, [
    'exec', 'wrangler', 'deploy', '--tag', sha, '--var', 'TECHDATA_FOOD_SOURCE:food',
  ]);
  const config = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
  assert.ok(config.vars.MCP_ENABLED_WRITE_PRODUCTS.split(',').includes('calorie-hosted-journal'));
  assert.ok(config.vars.MCP_ENABLED_WRITE_PRODUCTS.split(',').includes('anchor-hosted-journal'));
  assert.ok(!config.vars.MCP_ENABLED_WRITE_PRODUCTS.split(',').includes('anchor-icloud-native-parity'));
});

test('only a clean detached linked worktree at refreshed origin/main can use the exact-main receipt', async (t) => {
  const result = await attempt(t, 'detached-linked', exactRunArgs);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.calls.some(call => call.tool === 'git' && call.args.join(' ') === 'rev-parse refs/remotes/origin/main'));
  for (const scenario of ['detached-primary', 'detached-stale', 'branch','detached-matching-fork']) {
    const blocked = await attempt(t, scenario, exactRunArgs);
    assert.equal(blocked.status, 1, scenario);
    assert.equal(blocked.calls.some(call => call.tool === 'pnpm'), false);
    if (scenario === 'detached-matching-fork') {
      assert.match(blocked.stderr, /canonical Sass Maker GitHub repository/u);
      assert.equal(blocked.calls.some(call => call.tool === 'gh'), false);
    }
  }
  const missingReceipt = await attempt(t, 'detached-linked');
  assert.equal(missingReceipt.status, 1);
  assert.match(missingReceipt.stderr, /expected main/u);
});

test('source or linked origin/main drift during provider qualification prevents upload', async t => {
  for (const scenario of ['source-changed', 'detached-stale-after-ci']) {
    const result = await attempt(t, scenario, exactRunArgs);
    assert.equal(result.status, 1, scenario);
    assert.equal(result.calls.some(call => call.args[2] === 'deploy'), false);
  }
});

test('real Git restricted fetch and suppressed untracked status cannot bypass the guard', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'mcp-deploy-real-git-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const local = join(scratch, 'author');
  const remote = join(scratch, 'remote.git');
  const clone = join(scratch, 'clone');
  const linked = join(scratch, 'linked');
  const bin = join(scratch, 'bin');
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0' };
  const git = (cwd, ...args) => {
    const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd, env: gitEnv, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git(scratch, 'init', '--bare', '--initial-branch=main', remote);
  git(scratch, 'init', '--initial-branch=main', local);
  await mkdir(join(local, 'apps/mcp/scripts'), { recursive: true });
  await copyFile(deploy, join(local, 'apps/mcp/scripts/deploy.mjs'));
  git(local, 'add', '.');
  git(local, 'commit', '-m', 'fixture');
  git(local, 'remote', 'add', 'origin', remote);
  git(local, 'push', 'origin', 'main', 'main:other');
  git(scratch, 'clone', '--no-local', remote, clone);
  const old = git(clone, 'rev-parse', 'HEAD');
  git(clone, 'worktree', 'add', '--detach', linked, old);
  git(clone, 'config', 'remote.origin.fetch', '+refs/heads/other:refs/remotes/origin/other');
  await writeFile(join(local, 'new-main.txt'), 'advance');
  git(local, 'add', '.');
  git(local, 'commit', '-m', 'advance main');
  git(local, 'push', 'origin', 'main');
  const current = git(local, 'rev-parse', 'HEAD');
  git(clone, 'fetch', 'origin');
  assert.equal(git(clone, 'rev-parse', 'refs/remotes/origin/main'), old, 'default restricted fetch leaves the old tracking ref');
  const realGit = spawnSync('which', ['git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit);
  await mkdir(bin);
  await writeFile(join(bin, 'git'), `#!${process.execPath}
const args = process.argv.slice(2);
if (args.join(' ') === 'remote get-url origin') {
  process.stdout.write('https://github.com/sass-maker/saas-maker.git');
} else {
  process.exit(require('node:child_process').spawnSync(process.env.MCP_TEST_REAL_GIT, args, {stdio:'inherit'}).status ?? 1);
}
`, { mode: 0o755 });
  for (const name of ['gh', 'pnpm']) {
    await writeFile(join(bin, name), `#!${process.execPath}\nconsole.error('UNEXPECTED_PROVIDER_COMMAND');process.exit(99);`, { mode: 0o755 });
  }
  const verify = (checkout, ...args) => spawnSync(process.execPath, [join(checkout, 'apps/mcp/scripts/deploy.mjs'), ...args], {
    cwd: checkout, encoding: 'utf8', env: { ...gitEnv, PATH: `${bin}${delimiter}${process.env.PATH}`, MCP_TEST_REAL_GIT: realGit },
  });
  const stale = verify(linked, ...exactRunArgs, '--fleet-owner-read', 'enable');
  assert.equal(stale.status, 1, stale.stderr);
  assert.match(stale.stderr, /exact refreshed origin\/main/u);
  assert.doesNotMatch(stale.stderr, /UNEXPECTED_PROVIDER_COMMAND/u);
  assert.equal(git(clone, 'rev-parse', 'refs/remotes/origin/main'), current, 'the guarded explicit fetch updates the tracking ref');

  git(clone, 'config', 'status.showUntrackedFiles', 'no');
  await mkdir(join(clone, 'apps/mcp/src'), { recursive: true });
  await writeFile(join(clone, 'apps/mcp/src/hosted.js'), '// untracked fixture source\n');
  assert.equal(git(clone, 'status', '--porcelain'), '');
  assert.match(git(clone, 'status', '--porcelain', '--untracked-files=all'), /hosted\.js/u);
  const dirty = verify(clone, ...exactRunArgs, '--fleet-owner-read', 'enable');
  assert.equal(dirty.status, 1, dirty.stderr);
  assert.match(dirty.stderr, /working tree is dirty/u);
  assert.doesNotMatch(dirty.stderr, /UNEXPECTED_PROVIDER_COMMAND/u);
});

for (const scenario of [
  'exact-wrong-id', 'exact-wrong-repo', 'exact-fork', 'exact-wrong-workflow',
  'exact-wrong-branch', 'exact-stale-ci', 'exact-pr', 'exact-pending', 'exact-failed', 'exact-missing',
]) {
  test(`deploy blocks ${scenario} before any Worker upload`, async (t) => {
    const result = await attempt(t, scenario, exactRunArgs);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /could not read GitHub Actions run|not a successful mcp-ci.yml run/u);
    assert.equal(result.calls.some((call) => call.tool === 'pnpm'), false);
  });
}

test('deploy rejects malformed explicit run arguments before querying GitHub', async (t) => {
  const result = await attempt(t, 'exact-success', ['--ci-run-id', '../workflow']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /expected --ci-run-id/u);
  assert.deepEqual(result.calls, []);
});

test('explicit CI and Food source checks both run before switching', async (t) => {
  for (const args of [[...exactRunArgs, '--food-source', 'techdata'], ['--food-source', 'techdata', ...exactRunArgs]]) {
    const ok = await attempt(t, 'exact-success', args);
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(ok.calls.filter(call => call.tool === 'pnpm').at(-3).args, ['run', 'verify:food-source', 'candidate']);
    assert.equal(ok.calls.at(-1).args.at(-1), 'TECHDATA_FOOD_SOURCE:techdata');
    const blocked = await attempt(t, 'exact-fork', args);
    assert.equal(blocked.status, 1);
    assert.equal(blocked.calls.some(call => call.tool === 'pnpm'), false);
  }
  for (const args of [[...exactRunArgs, ...exactRunArgs], ['--food-source', 'food', '--food-source', 'techdata'], ['--food-source']]) {
    const rejected = await attempt(t, 'exact-success', args);
    assert.equal(rejected.status, 1);
    assert.deepEqual(rejected.calls, []);
  }
});

test('deploy applies only the selected Food source after existing release gates', async (t) => {
  for (const value of ['techdata', 'food']) {
    const args = ['--food-source', value];
    const result = await attempt(t, 'success', args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.calls.filter(call => call.tool === 'pnpm').length, value === 'techdata' ? 5 : 4);
    assert.deepEqual(result.calls.at(-1)?.args, ['exec', 'wrangler', 'deploy', '--tag', sha, '--var', 'TECHDATA_FOOD_SOURCE:' + value]);
    const failedCi = await attempt(t, 'failed-ci', args);
    assert.equal(failedCi.status, 1);
    assert.equal(failedCi.calls.some(call => call.tool === 'pnpm'), false);
  }
  const unsupported = await attempt(t, 'success', ['--food-source', 'other']);
  assert.equal(unsupported.status, 1);
  assert.deepEqual(unsupported.calls, []);
});

test('unready TechData blocks the explicit cutover before upload', async t => {
  const result = await attempt(t, 'unready-techdata', ['--food-source', 'techdata']);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /could not verify the live TechData source/u);
  assert.equal(result.calls.some(call => call.args.slice(0, 3).join(' ') === 'exec wrangler deploy'), false);
});

test('ordinary deploy carries forward only the known public selector', async (t) => {
  for (const source of ['techdata', 'food']) {
    const bindings = [{ name: 'UNRELATED', type: 'secret_text' }, { ...selector, text: source }];
    const result = await attempt(t, 'success', [], { version: { id: versionId, resources: { bindings } } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.calls.at(-1).args, ['exec', 'wrangler', 'deploy', '--tag', sha, '--var', 'TECHDATA_FOOD_SOURCE:' + source]);
  }
});

test('explicit Fleet owner read activation derives a complete config from the existing gateway and carries Food forward', async t => {
  const { $schema: _schema, ...base } = JSON.parse(await readFile(join(root, 'wrangler.jsonc'), 'utf8'));
  const result = await attempt(t, 'success', ['--fleet-owner-read', 'enable'], {
    version: versionWith([...secretBindings, selector]),
  });
  assert.equal(result.status, 0, result.stderr);
  const upload = result.calls.at(-1);
  assert.deepEqual(upload.args.slice(0, 7), ['exec', 'wrangler', 'deploy', '--tag', sha, '--strict', '--config']);
  assert.deepEqual(upload.config, {
    ...base, main: join(root, base.main), keep_vars: true,
    compatibility_flags: ownerFlags,
    vars: {...base.vars, TECHDATA_FOOD_SOURCE: 'techdata', MCP_ENABLED_FLEET_OWNER_READ: '1'},
    services:[{binding:'FLEET_OWNER_MCP',service:'app-health-fleet-owner',entrypoint:'FleetOwnerMcp'}],
    routes:[...base.routes,{pattern:'mcp.sassmaker.com',custom_domain:true}],
    secrets:{required:existingSecrets},
  });
  await assert.rejects(readFile(upload.args.at(-1)), {code:'ENOENT'});
  await assert.rejects(stat(dirname(upload.args.at(-1))), {code:'ENOENT'});
});

test('owner deployment failure retains its exit status and cleans Wrangler scratch files', async t => {
  const result = await attempt(t, 'owner-upload-failed', ['--fleet-owner-read', 'enable'], {
    version: versionWith([...secretBindings, selector]),
  });
  assert.equal(result.status, 7);
  assert.match(result.stderr, /wrangler deploy exited with status 7/u);
  await assert.rejects(stat(dirname(result.calls.at(-1).args.at(-1))), {code:'ENOENT'});
});

test('a scratch cleanup error reports a warning without masking a successful owner deployment', async t => {
  const result = await attempt(t, 'cleanup-failed', ['--fleet-owner-read', 'enable'], {
    version: versionWith([...secretBindings, selector]),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /deploy cleanup warning:.*EACCES/u);
});

test('a valid active owner route survives ordinary deploy, including an explicit public Food change', async t => {
  const active = versionWith([...secretBindings, ownerSelector, ownerService, selector], ownerFlags);
  for (const args of [[], ['--food-source','food']]) {
    const result = await attempt(t, 'success', args, {version:active});
    assert.equal(result.status,0,result.stderr);
    const upload=result.calls.at(-1);
    assert.equal(upload.config.vars.MCP_ENABLED_FLEET_OWNER_READ, '1');
    assert.equal(upload.config.vars.TECHDATA_FOOD_SOURCE,args.length?'food':'techdata');
    assert.equal(upload.config.routes.at(-1).pattern,'mcp.sassmaker.com');
  }
});

test('ambiguous active owner binding, flags, or unrelated runtime flag drift fail before upload', async t => {
  for (const version of [versionWith([ownerSelector]),versionWith([ownerService]),
    versionWith([ownerSelector,ownerSelector,ownerService],ownerFlags),
    versionWith([ownerSelector,{...ownerService,service:'other'}],ownerFlags),
    versionWith([ownerSelector,{...ownerService,environment:'staging'}],ownerFlags),
    versionWith([ownerSelector,{...ownerService,entrypoint:'PRIVATE_METADATA_CANARY'}],ownerFlags),
    versionWith([ownerSelector,ownerService],baseFlags),
    versionWith([ownerSelector,ownerService],[...ownerFlags,'unexpected_flag']),
  ]) {
    const result=await attempt(t,'success',[],{version});
    assert.equal(result.status,1);
    assert.match(result.stderr,/deploy blocked:/u);
    assert.doesNotMatch(result.stdout+result.stderr,/PRIVATE_METADATA_CANARY/u);
    assert.equal(result.calls.some(call=>call.args[2]==='deploy'),false);
  }
});

test('owner activation has explicit syntax and retains existing CI gates', async t => {
  for (const args of [['--fleet-owner-read'],['--fleet-owner-read','false'],['--fleet-owner-read','enable','--fleet-owner-read','enable']]) {
    const result=await attempt(t,'success',args);
    assert.equal(result.status,1);
    assert.deepEqual(result.calls,[]);
  }
  const blocked=await attempt(t,'failed-ci',['--fleet-owner-read','enable']);
  assert.equal(blocked.status,1);
  assert.equal(blocked.calls.some(call=>call.tool==='pnpm'),false);
});

test('ordinary deploy rejects incomplete, ambiguous and unverifiable cloud state without upload or a metadata leak', async (t) => {
  const versionWith = bindings => ({ version: { id: versionId, resources: { bindings } } });
  const cases = [
    ['metadata-error', {}],
    ['malformed-json', {}],
    ['missing-deployment', { deployment: {} }],
    ['split', { deployment: { versions: [deployment.versions[0], { version_id: versionId, percentage: 0 }] } }],
    ['partial', { deployment: { versions: [{ version_id: versionId, percentage: 99 }] } }],
    ['bad-id', { deployment: { versions: [{ version_id: '--help', percentage: 100 }] } }],
    ['unmatched-version', { version: { ...metadata, id: 'different' } }],
    ['no-inventory', { version: { id: versionId } }],
    ['malformed-inventory', versionWith([{}])],
    ['duplicate', versionWith([selector, selector])],
    ['missing-text', versionWith([{ name: selector.name, type: selector.type }])],
    ['wrong-value', versionWith([{ ...selector, text: 'PRIVATE_METADATA_CANARY' }])],
    ['wrong-type', versionWith([{ ...selector, type: 'secret_text', text: 'PRIVATE_METADATA_CANARY' }])],
    ['changed-active-version', { secondDeployment: { versions: [{ version_id: 'bbbbbbbb-1111-4222-8333-0123456789ab', percentage: 100 }] } }],
  ];
  for (const [scenario, response] of cases) {
    const result = await attempt(t, scenario, [], response);
    assert.equal(result.status, 1, scenario);
    assert.match(result.stderr, /deploy blocked:/u, scenario);
    assert.doesNotMatch(result.stdout + result.stderr, /PRIVATE_METADATA_CANARY/u, scenario);
    assert.equal(result.calls.some(call => call.tool === 'pnpm' && call.args[2] === 'deploy'), false, scenario);
  }
});


test('candidate qualification stops at health while TechData is still forwarding reads', async () => {
  const { verifyFoodCandidate } = await import('./verify-food-source.mjs');
  let requests = 0;
  await assert.rejects(verifyFoodCandidate(async url => {
    requests++;
    assert.equal(url.pathname, '/api/food/health');
    return Response.json({ readSource: 'http', sourceComplete: true, products: 100 });
  }), /direct catalog is not ready/u);
  assert.equal(requests, 1);
});
