import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classify, inspect, previousCaches } from '../scripts/clean-idle-worktrees.mjs';

const mac = { skip: process.platform !== 'darwin' };
function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'fleet-maintenance-test-'));
  t.after(() => execFileSync('/usr/bin/trash', [root]));
  const repo = join(root, 'repo');
  const tree = join(root, 'linked');
  mkdirSync(repo);
  const git = (cwd, ...args) => execFileSync('/usr/bin/git', ['-C', cwd, ...args],
    { stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git(repo, 'init', '-b', 'main');
  writeFileSync(join(repo, '.gitignore'), 'build/\nnode_modules/\n');
  git(repo, 'add', '.gitignore');
  git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'initial');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(repo, 'worktree', 'add', '--detach', tree);
  const scan = (kind = 'temporary', busy = () => false, now = Date.now() + 72 * 3600000) => {
    const actions = [];
    inspect(repo, tree, kind, { busy, now, act: (action, path) => actions.push([action, path]) });
    return actions;
  };
  return { tree, repo, git, scan };
}

test('only directly scoped paths qualify', () => {
  assert.equal(classify('/private/tmp/task', '/managed', '/temp'), 'temporary');
  assert.equal(classify('/managed/retired/task', '/managed', '/temp'), 'retired');
  assert.equal(classify('/private/tmp/project/task', '/managed', '/temp'), undefined);
  assert.equal(classify('/managed/other/task', '/managed', '/temp'), undefined);
});

test('only merged idle clean temporary worktrees qualify for Git removal', mac, t => {
  const { scan, tree, git, repo } = fixture(t);
  assert.deepEqual(scan(), [['remove-merged', tree]]);
  assert.deepEqual(scan('temporary', () => true), []);
  assert.deepEqual(scan('temporary', () => false, Date.now()), []);
  assert.deepEqual(scan('managed'), []);
  assert.deepEqual(scan('retired'), []);
  git(repo, 'worktree', 'lock', tree);
  assert.deepEqual(scan(), []);
  git(repo, 'worktree', 'unlock', tree);
  writeFileSync(join(tree, 'new'), 'work');
  assert.deepEqual(scan(), []);
  git(tree, 'add', 'new');
  git(tree, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'local');
  assert.deepEqual(scan(), []);
});

test('select only previous DerivedData and never follow symlinks or touch archives', mac, t => {
  const { scan, tree } = fixture(t);
  const release = join(tree, 'build', 'release-mac.previous-20261221T060000Z');
  const dd = join(release, 'dd');
  mkdirSync(join(dd, 'Build'), { recursive: true });
  writeFileSync(join(dd, 'info.plist'), '');
  mkdirSync(join(release, 'Example.xcarchive'));
  symlinkSync(release, join(tree, 'build', 'release-mac.previous-20261222T060000Z'));
  symlinkSync(release, join(tree, 'build', 'release-mac'));
  assert.deepEqual(previousCaches(tree), [dd]);
  assert.deepEqual(scan(), [['trash-cache', dd]]);
  assert.deepEqual(scan('temporary', () => true), []);
  assert.ok(existsSync(join(release, 'Example.xcarchive')));
  writeFileSync(join(dd, 'unknown'), '');
  assert.deepEqual(scan(), []);
});

test('retired pnpm cleanup requires install metadata and respects retention pins', mac, t => {
  const { scan, tree, git } = fixture(t);
  for (const name of ['package.json', 'pnpm-lock.yaml']) writeFileSync(join(tree, name), '');
  git(tree, 'add', 'package.json', 'pnpm-lock.yaml');
  git(tree, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'manifest');
  const modules = join(tree, 'node_modules');
  mkdirSync(join(modules, '.pnpm'), { recursive: true });
  assert.deepEqual(scan('retired'), []);
  writeFileSync(join(modules, '.modules.yaml'), '');
  assert.deepEqual(scan('retired'), [['trash-cache', modules]]);
  assert.deepEqual(scan('managed'), []);
  writeFileSync(join(tree, '.fleet-keep'), '');
  assert.deepEqual(scan('retired'), []);
});

test('reject a descendant changed during size measurement even when the cache inode is stable', mac, t => {
  const { repo, tree } = fixture(t);
  const dd = join(tree, 'build', 'release-mac.previous-20261221T060000Z', 'dd');
  mkdirSync(join(dd, 'Build'), { recursive: true });
  writeFileSync(join(dd, 'info.plist'), '');
  const child = join(dd, 'Build', 'artifact');
  writeFileSync(child, 'first');
  let checked = false;
  inspect(repo, tree, 'managed', {
    now: Date.now() + 7 * 3600000,
    busy: () => false,
    act(_action, _path, _repo, recheck) {
      assert.equal(recheck(), true);
      writeFileSync(child, 'updated');
      utimesSync(child, new Date(), new Date(Date.now() + 2 * 3600000));
      assert.equal(recheck(), false);
      checked = true;
    },
  });
  assert.ok(checked);
});

test('private detached history survives until it has a shared recovery ref', mac, t => {
  const { tree, git, scan } = fixture(t);
  git(tree, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '--allow-empty', '-m', 'private');
  const tip = git(tree, 'rev-parse', 'HEAD').toString().trim();
  git(tree, 'switch', '--detach', 'origin/main');
  assert.deepEqual(scan(), []);
  git(tree, 'tag', 'saved', tip);
  assert.deepEqual(scan(), [['remove-merged', tree]]);
  git(tree, 'update-ref', '-d', 'refs/remotes/origin/main');
  assert.deepEqual(scan(), []);
});

test('skip recent sources and nonignored installs without aborting the scan', mac, t => {
  const { tree, git, scan } = fixture(t);
  for (const name of ['package.json', 'pnpm-lock.yaml']) writeFileSync(join(tree, name), '');
  git(tree, 'add', 'package.json', 'pnpm-lock.yaml');
  git(tree, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org', 'commit', '-m', 'manifest');
  const modules = join(tree, 'node_modules');
  mkdirSync(join(modules, '.pnpm'), { recursive: true });
  writeFileSync(join(modules, '.modules.yaml'), '');
  const recent = new Date(Date.now() + 60 * 3600000);
  utimesSync(join(tree, 'package.json'), recent, recent);
  assert.deepEqual(scan(), []);
  writeFileSync(join(tree, '.gitignore'), '');
  assert.deepEqual(scan(), []);
});

test('private fetch and worktree config prevent removal', mac, t => {
  const { tree, git, scan } = fixture(t);
  const admin = git(tree, 'rev-parse', '--absolute-git-dir').toString().trim();
  const tip = git(tree, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.org',
    'commit-tree', 'HEAD^{tree}', '-m', 'private').toString().trim();
  writeFileSync(join(admin, 'FETCH_HEAD'), tip + '\t\tprivate\n');
  assert.deepEqual(scan(), []);
  git(tree, 'tag', 'saved', tip);
  assert.deepEqual(scan(), [['remove-merged', tree]]);
  writeFileSync(join(admin, 'config.worktree'), '');
  assert.deepEqual(scan(), []);
});

test('rotated SwiftPM dependencies must be clean and recoverable', mac, t => {
  const { tree, git, scan } = fixture(t);
  const dd = join(tree, 'build', 'release-mac.previous-20261221T060000Z', 'dd');
  const source = join(dd, 'SourcePackages');
  const mirror = join(source, 'repositories', 'dependency');
  const checkout = join(source, 'checkouts', 'dependency');
  mkdirSync(join(dd, 'Build'), { recursive: true });
  mkdirSync(mirror, { recursive: true });
  mkdirSync(join(source, 'checkouts'));
  writeFileSync(join(dd, 'info.plist'), '');
  writeFileSync(join(source, 'workspace-state.json'), '{}');
  git(mirror, 'init', '--bare');
  git(tree, 'push', mirror, 'HEAD:refs/heads/main');
  git(source, 'clone', '--shared', '-b', 'main', mirror, checkout);
  git(checkout, 'switch', '--detach');
  writeFileSync(join(checkout, '.git', 'objects', 'info', 'alternates'), '/previous/mirror/objects\n');
  assert.deepEqual(scan(), [['trash-cache', dd]]);
  writeFileSync(join(checkout, '.gitignore'), 'edit');
  assert.deepEqual(scan(), []);
});
