// macOS supplement to fleet-workspace maintain. No force, prune or branch deletion.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const hour = 3600000;
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const file = path => stat(path)?.isFile();
const dir = path => stat(path)?.isDirectory();
const pinned = path => ['.keep', '.fleet-keep'].some(name => stat(join(path, name)));
const owned = path => dir(path) && stat(path).uid === process.getuid() && realpathSync(path) === path;
const execute = (env, bin, ...args) => execFileSync(bin, args, {
  env,
  encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'],
});
const command = (...args) => execute(process.env, ...args);
const gitWith = env => (repo, ...args) => execute(env, '/usr/bin/git', '--no-optional-locks',
  '-c', 'core.fsmonitor=false', '-C', repo, ...args).trimEnd();

const git = gitWith(process.env);

function idle(path, hours, now) {
  const cutoff = new Date(now - hours * hour).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  return !command('/usr/bin/find', '-x', path, '(', '-newermt', cutoff,
    '-o', '-newerct', cutoff, '-o', '-name', '.fleet-keep', '-o', '-name', '.env',
    '-o', '-name', '.env.local', ')', '-print', '-quit');
}

function inUse(path) {
  const output = command('/usr/sbin/lsof', '-nP', '-u', String(process.getuid()), '-Fn');
  if (!output.includes('\nn/')) throw Error('No open-file visibility');
  return output.split('\n').some(line => line === 'n' + path || line.startsWith('n' + path + '/'));
}

function linked(repo, tree) {
  if (!owned(tree) || !file(join(tree, '.git')) || pinned(tree)) return false;
  const admin = git(tree, 'rev-parse', '--absolute-git-dir');
  return dirname(admin) === join(repo, '.git', 'worktrees') && owned(admin)
    && git(tree, 'rev-parse', '--show-toplevel') === tree
    && !['locked', 'index.lock', 'HEAD.lock', 'rebase-merge', 'rebase-apply',
      'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START', 'sequencer']
      .some(name => stat(join(admin, name)));
}

function cleanPackages(dd) {
  const packages = join(dd, 'SourcePackages');
  if (!stat(packages)) return true;
  if (!owned(packages) || !file(join(packages, 'workspace-state.json'))) return false;
  const checkouts = join(packages, 'checkouts');
  if (!stat(checkouts)) return true;
  // Xcode embeds absolute Git alternates. After release rotation, resolve the
  // original object databases from this snapshot without editing its metadata.
  const repos = join(packages, 'repositories');
  if (!owned(repos)) return false;
  const objects = readdirSync(repos).map(name => join(repos, name, 'objects'));
  if (!objects.length || !objects.every(path => owned(path) && !path.includes(':'))) return false;
  const check = gitWith({ ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects.join(':') });
  return owned(checkouts) && readdirSync(checkouts).every(name => {
    const source = join(checkouts, name);
    return owned(source) && dir(join(source, '.git'))
      && check(source, 'rev-parse', '--show-toplevel') === source
      && !check(source, 'status', '--porcelain', '--ignored', '--untracked-files=all')
      && !check(source, 'branch', '--show-current')
      && check(source, 'branch', '-r', '--contains', 'HEAD');
  });
}

const xcode = new Set(['Build', 'Logs', 'info.plist', 'SourcePackages',
  'CompilationCache.noindex', 'ModuleCache.noindex', 'SDKStatCaches.noindex']);

export function previousCaches(tree) {
  const build = join(tree, 'build');
  if (!owned(build) || pinned(build)) return [];
  const results = [];
  for (const name of readdirSync(build)) {
    if (!/^release-(mac|ios)\.previous-\d{8}T\d{6}Z$/.test(name)) continue;
    const release = join(build, name);
    const dd = join(release, 'dd');
    if (owned(release) && !pinned(release) && owned(dd) && file(join(dd, 'info.plist'))
      && dir(join(dd, 'Build')) && readdirSync(dd).every(item => xcode.has(item))) results.push(dd);
  }
  return results;
}

function matches(tree, ...args) {
  try { git(tree, ...args); return true; }
  catch (error) {
    if (error.status === 1) return false;
    throw error;
  }
}

function sharedHistory(tree, admin) {
  // Removing a worktree also deletes its private HEAD reflog and refs.
  const log = join(admin, 'logs', 'HEAD');
  if (!file(log) || stat(log).size > 1024 * 1024) return false;
  const ids = new Set();
  for (const line of readFileSync(log, 'utf8').trimEnd().split('\n')) {
    const [old, next] = line.split(' ');
    for (const id of [old, next]) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) return false;
      if (!/^0+$/.test(id)) ids.add(id);
    }
  }
  if (!ids.size || ids.size > 1000) return false;
  if (stat(join(admin, 'ORIG_HEAD'))) ids.add('ORIG_HEAD');
  if (git(tree, 'for-each-ref', 'refs/worktree', 'refs/bisect', 'refs/rewritten')) return false;
  return !git(tree, 'rev-list', '-1', ...ids, '--not', '--branches', '--tags', '--remotes');
}

export function removable(tree, now) {
  // Even an ignored file blocks Git removal. Git itself discards ignored files.
  const admin = git(tree, 'rev-parse', '--absolute-git-dir');
  if (stat(join(tree, '.gitmodules')) || pinned(tree)
    || !idle(tree, 48, now) || !idle(admin, 48, now)
    || git(tree, 'status', '--porcelain', '--ignored', '--untracked-files=all')
    || git(tree, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory')
    || git(tree, 'ls-files', '-v').split('\n').some(line => /^[a-zS] /.test(line))) return false;
  return matches(tree, 'show-ref', '--quiet', '--verify', 'refs/remotes/origin/main')
    && matches(tree, 'merge-base', '--is-ancestor', 'HEAD', 'refs/remotes/origin/main')
    && sharedHistory(tree, admin);
}

export function inspect(repo, tree, kind, { now, busy, act }) {
  if (!linked(repo, tree)) return;
  const head = git(tree, 'rev-parse', 'HEAD');
  const valid = () => linked(repo, tree) && git(tree, 'rev-parse', 'HEAD') === head;
  function cache(path, hours, qualify) {
    if (!owned(path) || pinned(path)) return;
    const original = stat(path);
    const relative = path.slice(tree.length + 1);
    if (git(tree, 'ls-files', '--', relative) || !matches(tree, 'check-ignore', '-q', '--', relative)
      || !idle(path, hours, now)
      || !qualify() || busy(tree) || !valid() || !owned(path)
      || stat(path).ino !== original.ino || stat(path).ctimeMs !== original.ctimeMs
      || pinned(dirname(path))) return;
    act('trash-cache', path, repo, () => valid() && owned(path)
      && stat(path).ino === original.ino && stat(path).ctimeMs === original.ctimeMs
      && !pinned(dirname(path)) && !pinned(path) && !busy(tree)
      && qualify() && idle(path, hours, now) && valid() && owned(path)
      && stat(path).ino === original.ino && !pinned(dirname(path)));
  }
  if (kind === 'retired' || kind === 'temporary') {
    const modules = join(tree, 'node_modules');
    if (file(join(tree, 'package.json')) && file(join(tree, 'pnpm-lock.yaml'))
      && owned(modules) && dir(join(modules, '.pnpm')) && file(join(modules, '.modules.yaml'))) {
      cache(modules, 48, () => idle(tree, 48, now)
        && idle(git(tree, 'rev-parse', '--absolute-git-dir'), 48, now)
        && !git(tree, 'status', '--porcelain', '--untracked-files=normal'));
    }
  }
  for (const dd of previousCaches(tree)) cache(dd, 6, () => cleanPackages(dd));
  if (kind === 'temporary' && removable(tree, now) && !busy(tree) && valid())
    act('remove-merged', tree, repo, () => valid() && removable(tree, now) && !busy(tree));
}

export function classify(tree, managed, temp) {
  if (dirname(tree) === join(managed, 'retired')) return 'retired';
  if (dirname(tree) === join(managed, 'worktrees')) return 'managed';
  if (dirname(tree) === '/private/tmp' || dirname(tree) === temp
    || (dirname(dirname(tree)) === temp && basename(dirname(tree)).startsWith('tmp.'))) return 'temporary';
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const fleet = join(homedir(), 'Desktop', 'fleet');
  const managed = join(homedir(), 'Library/Application Support/Fleet/Agent Workspaces.noindex');
  const temp = realpathSync(tmpdir());
  const apply = process.argv.length === 3 && process.argv[2] === '--apply';
  const report = { at: new Date(), apply, scanned: 0, actions: [], errors: [] };
  function act(action, path, repo, recheck) {
    const kib = Number(command('/usr/bin/du', '-sk', path).split('\t')[0]);
    if (apply) {
      if (!recheck()) return;
      if (action === 'trash-cache') command('/usr/bin/trash', path);
      else git(repo, 'worktree', 'remove', '--', path);
      if (stat(path)) throw Error('Target remains after cleanup');
    }
    report.actions.push({ action, path, kib });
  }
  for (const name of readdirSync(fleet)) {
    const repo = join(fleet, name);
    if (name.startsWith('.') || !owned(repo) || !dir(join(repo, '.git'))) continue;
    try {
      const records = git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0\0');
      for (const record of records.slice(1)) {
        const tree = record.split('\0')[0].slice('worktree '.length);
        const kind = classify(tree, managed, temp);
        if (!kind || !dir(tree) || /\0(locked|prunable)/.test(record)) continue;
        try {
          report.scanned++;
          inspect(repo, tree, kind, { now: Date.now(), busy: inUse, act });
        } catch (error) { report.errors.push([tree, error.message.split('\n')[0]]); }
      }
    } catch (error) { report.errors.push([repo, error.message.split('\n')[0]]); }
  }
  console.log(JSON.stringify(report));
  if (report.errors.length || !report.scanned) process.exitCode = 1;
}
