import { execFileSync } from "node:child_process";
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { busy, sweep } from '../scripts/clean-task-evidence.mjs';

function fixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fleet-evidence-test-'));
  const task = join(root, 'project');
  const source = join(task, 'review-source');
  const path = join(source, 'node_modules');
  mkdirSync(join(path, '.pnpm'), { recursive: true });
  for (const name of ['package.json', 'pnpm-lock.yaml', 'node_modules/.modules.yaml',
    'node_modules/.pnpm/.keep']) writeFileSync(join(source, name), '');
  return { root, task, source, path };
}

const idle = { now: Date.now() + 9 * 86400000, active: () => false };

test('preview is inert, apply moves only generated output once', { skip: process.platform !== 'darwin' }, () => {
  const { root, path } = fixture();
  assert.deepEqual(sweep(root, idle), { eligible: [path], moved: [], errors: 0 });
  const move = p => renameSync(p, join(root, 'mock-trash'));
  assert.deepEqual(sweep(root, { ...idle, move }).moved, [path]);
  assert.deepEqual(sweep(root, { ...idle, move }).eligible, []);
});

test('recent, active, pinned, symlinked and unknown data stay put', () => {
  const { root, task, path } = fixture();
  assert.deepEqual(sweep(root).eligible, []);
  assert.deepEqual(sweep(root, { ...idle, active: () => true }).eligible, []);
  writeFileSync(join(task, '.fleet-keep'), '');
  symlinkSync(task, join(root, 'linked'));
  const unknown = join(root, 'other', 'review-source', 'node_modules');
  mkdirSync(unknown, { recursive: true });
  assert.deepEqual(sweep(root, idle).eligible, []);
  assert.throws(() => sweep(join(root, 'linked'), idle), /Unsafe/);
});

test('failed process inspection and changed identity block moves', { skip: process.platform !== 'darwin' }, () => {
  const { root, path } = fixture();
  const move = () => assert.fail('unsafe move');
  const failed = sweep(root, { ...idle, move, active() { throw Error('visibility unavailable'); } });
  assert.equal(failed.errors, 1);
  const changed = sweep(root, { ...idle, move, active() {
    renameSync(path, path + '-old');
    mkdirSync(path);
    return false;
  } });
  assert.deepEqual(changed, { eligible: [], moved: [], errors: 0 });
});

test('Swift cache requires lockfile and rejects unknown checkout data', { skip: process.platform !== 'darwin' }, () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fleet-swift-test-'));
  const project = join(root, 'task', 'native-proof');
  const path = join(project, '.build');
  mkdirSync(join(path, 'checkouts'), { recursive: true });
  for (const name of ['Package.swift', '.build/CACHEDIR.TAG', '.build/workspace-state.json'])
    writeFileSync(join(project, name), '');
  assert.deepEqual(sweep(root, idle).eligible, []);
  writeFileSync(join(project, 'Package.resolved'), '');
  assert.deepEqual(sweep(root, idle).eligible, [path]);
  for (const name of ['.buildSystem_debug', '.buildSystem_release', 'manifest.pif', '.lock', 'debug.yaml'])
    writeFileSync(join(path, name), '');
  for (const name of ['out', 'prebuilts', 'arm64-apple-macosx']) mkdirSync(join(path, name));
  assert.deepEqual(sweep(root, idle).eligible, [path]);
  writeFileSync(join(path, 'notes'), 'keep');
  assert.deepEqual(sweep(root, idle).eligible, []);
  renameSync(join(path, 'notes'), join(root, 'notes'));
  mkdirSync(join(path, 'checkouts', 'unknown'));
  assert.deepEqual(sweep(root, idle).eligible, []);
});

test('unignored evidence is ineligible without a scan error', { skip: process.platform !== 'darwin' }, () => {
  const { root, source } = fixture();
  execFileSync('/usr/bin/git', ['-C', source, 'init', '-q']);
  assert.deepEqual(sweep(root, idle), { eligible: [], moved: [], errors: 0 });
});

test('a late change to nested evidence cancels the move', { skip: process.platform !== 'darwin' }, () => {
  const { root, path } = fixture();
  const result = sweep(root, { ...idle, active() {
    const future = new Date(idle.now);
    utimesSync(join(path, '.pnpm', '.keep'), future, future);
    return false;
  }, move() { assert.fail('recent activity'); } });
  assert.deepEqual(result, { eligible: [], moved: [], errors: 0 });
});

test('busy detects a non-ASCII cwd under the launch locale', { skip: process.platform !== 'darwin' }, () => {
  const { root } = fixture();
  const cwd = join(root, 'café');
  mkdirSync(cwd);
  const url = new URL('../scripts/clean-task-evidence.mjs', import.meta.url).href;
  const script = 'import { busy } from ' + JSON.stringify(url) + '; if (!busy(process.cwd())) process.exit(1)';
  execFileSync(process.execPath, ['--input-type=module', '-e', script, 'check'], { cwd, env: {} });
  assert.ok(busy('unsafe\\path'));
});

test('preserve hidden edits and local refs in a Swift checkout', { skip: process.platform !== 'darwin' }, () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fleet-checkout-test-'));
  const project = join(root, 'task', 'native-proof');
  const path = join(project, '.build');
  const repo = join(path, 'checkouts', 'dependency');
  mkdirSync(repo, { recursive: true });
  for (const name of ['Package.swift', 'Package.resolved', '.build/CACHEDIR.TAG', '.build/workspace-state.json'])
    writeFileSync(join(project, name), '');
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', repo, '-c', 'user.name=Fixture',
    '-c', 'user.email=test@example.org', ...args], { stdio: 'pipe', env: { GIT_CONFIG_GLOBAL: '/dev/null' } });
  git('init', '-b', 'main');
  writeFileSync(join(repo, 'file'), 'initial');
  git('add', 'file');
  git('commit', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '--detach');
  assert.deepEqual(sweep(root, idle).eligible, [path]);
  git('update-index', '--assume-unchanged', 'file');
  assert.deepEqual(sweep(root, idle).eligible, []);
  git('update-index', '--no-assume-unchanged', 'file');
  git('commit', '--allow-empty', '-m', 'local');
  const privateTip = git('rev-parse', 'HEAD').toString().trim();
  git('switch', '--detach', 'main');
  assert.deepEqual(sweep(root, idle).eligible, []);
  git('branch', 'private', privateTip);
  assert.deepEqual(sweep(root, idle).eligible, []);
  git('update-ref', 'refs/stash', 'private');
  git('update-ref', 'refs/remotes/origin/private', 'private');
  assert.deepEqual(sweep(root, idle).eligible, []);
});
