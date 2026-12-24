// macOS LaunchAgent. Keep source and evidence in place. Never empty Trash.
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const week = 7 * 86400000;
const stat = path => lstatSync(path, { throwIfNoEntry: false });
const file = path => stat(path)?.isFile();
const dir = path => stat(path)?.isDirectory();
const run = (bin, ...args) => execFileSync(bin, args, {
  env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
  encoding: 'utf8', timeout: 60000, maxBuffer: 32 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'],
});

function generated(path) {
  const project = dirname(path);
  if (basename(path) === 'node_modules') {
    if (!['review-source', 'review-runtime', 'qualified-source'].includes(basename(project))) return false;
    return file(join(project, 'package.json')) && file(join(project, 'pnpm-lock.yaml'))
      && file(join(path, '.modules.yaml')) && dir(join(path, '.pnpm'));
  }
  return ['runtime', 'configure-blocking', 'native-proof'].includes(basename(project))
    && basename(path) === '.build' && file(join(project, 'Package.swift'))
    && file(join(project, 'Package.resolved')) && file(join(path, 'CACHEDIR.TAG'))
    && file(join(path, 'workspace-state.json')) && dir(join(path, 'checkouts'));
}

function git(cwd, ...args) {
  return run('/usr/bin/git', '--no-optional-locks', '-C', cwd,
    '-c', 'core.fsmonitor=false', ...args);
}

export function sharedHistory(git, tree, admin, dependency = false) {
  // Removing a worktree also deletes its private HEAD reflog and refs.
  if (stat(join(admin, 'config.worktree'))) return false;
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
  const fetch = join(admin, 'FETCH_HEAD');
  if (stat(fetch)) {
    if (!file(fetch) || stat(fetch).size > 1024 * 1024) return false;
    for (const line of readFileSync(fetch, 'utf8').split('\n').filter(Boolean)) {
      const id = line.split('\t')[0];
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)) return false;
      ids.add(id);
    }
  }
  if (!ids.size || ids.size > 1000) return false;
  if (stat(join(admin, 'ORIG_HEAD'))) ids.add('ORIG_HEAD');
  if (git(tree, 'for-each-ref', 'refs/worktree', 'refs/bisect', 'refs/rewritten')) return false;
  // The cache's mirror moves to Trash too. Only remote-tracking branches
  // establish independent reachability for an off-branch tag.
  if (dependency) return !git(tree, 'rev-list', '-1', ...ids, '--branches', '--tags', '--not', '--remotes').trim();
  return !git(tree, 'rev-list', '-1', ...ids, '--not', '--branches', '--tags', '--remotes');
}

export function disposableCheckout(check, repo) {
  return check(repo, 'rev-parse', '--show-toplevel').trimEnd() === repo
    && !check(repo, 'status', '--porcelain', '--ignored', '--untracked-files=all')
    && !check(repo, 'branch', '--show-current')
    && !check(repo, 'for-each-ref', 'refs/stash')
    && sharedHistory(check, repo, join(repo, '.git'), true)
    && !check(repo, 'ls-files', '-v').split('\n').some(line => /^[a-zS] /.test(line))
    && Boolean(check(repo, 'branch', '-r', '--contains', 'HEAD').trim());
}

function cleanSource(path) {
  const project = dirname(path);
  if (stat(join(project, '.git'))) {
    if (!dir(join(project, '.git')) || git(project, 'ls-files', '--', basename(path))) return false;
    if (git(project, 'status', '--porcelain', '--untracked-files=no')) return false;
    try { git(project, 'check-ignore', '-q', '--', basename(path)); }
    catch (error) {
      if (error.status === 1) return false;
      throw error;
    }
  }
  if (basename(path) === '.build') {
    const known = new Set(['artifacts', 'checkouts', 'repositories', 'workspace-state.json',
      'CACHEDIR.TAG', 'build.db', 'debug.yaml', 'release.yaml', 'debug', 'release',
      '.buildSystem_debug', '.buildSystem_release', 'manifest.pif', 'out', '.lock', 'prebuilts',
      'arm64-apple-macosx', 'x86_64-apple-macosx', 'plugins']);
    if (readdirSync(path).some(name => !known.has(name))) return false;
    for (const name of readdirSync(join(path, 'checkouts'))) {
      const repo = join(path, 'checkouts', name);
      if (!dir(repo) || !dir(join(repo, '.git')) ||
          !disposableCheckout(git, repo)) return false;
    }
  }
  return true;
}

export function busy(task) {
  if (/[\\\x00-\x1f\x7f]/u.test(task)) return true;
  const open = run('/usr/sbin/lsof', '-nP', '-u', String(process.getuid()), '-Fn');
  if (!open.includes('\nn/')) throw Error('No open-file visibility');
  return open.split('\n').some(line => line === 'n' + task || line.startsWith('n' + task + '/'));
}

export function sweep(root, { now = Date.now(), active = busy, move } = {}) {
  const report = { eligible: [], moved: [], errors: 0 };
  if (!existsSync(root)) return report;
  if (!dir(root) || realpathSync(root) !== root) throw Error('Unsafe evidence root');
  const device = stat(root).dev;
  const stale = info => info && info.dev === device && info.uid === process.getuid()
    && Math.max(info.mtimeMs, info.ctimeMs) < now - week;

  function visit(parent, task, depth) {
    const info = stat(parent);
    if (depth > 5 || !info?.isDirectory() || info.dev !== device || info.uid !== process.getuid()
      || now - info.mtimeMs < 3 * 86400000 || stat(join(parent, '.keep'))
      || stat(join(parent, '.fleet-keep'))) return;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(parent, entry.name);
      if (!dir(path)) continue;
      if (!['node_modules', '.build'].includes(entry.name)) {
        if (!entry.name.startsWith('.') && !stat(join(parent, '.git'))) visit(path, task, depth + 1);
        continue;
      }
      const before = stat(path);
      if (stat(join(path, '.keep')) || !stale(before) || !generated(path) || !cleanSource(path)) continue;
      // Do not follow links, including pnpm links to packages outside this tree.
      const cutoff = new Date(now - week).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
      const changed = () => run('/usr/bin/find', '-x', path, '(', '-newermt', cutoff,
        '-o', '-newerct', cutoff, '-o', '-name', '.fleet-keep', ')', '-print', '-quit');
      if (changed()) continue;
      if (active(task) || realpathSync(path) !== path || !stale(stat(path))
        || stat(parent).mtimeMs !== info.mtimeMs || !generated(path)
        || stat(path).ino !== before.ino || stat(join(task, '.keep'))
        || stat(join(task, '.fleet-keep')) || stat(join(parent, '.fleet-keep'))
        || stat(join(path, '.keep')) || !cleanSource(path) || changed()) continue;
      report.eligible.push(path);
      if (move) {
        move(path);
        report.moved.push(path);
      }
    }
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const task = join(root, entry.name);
    try { visit(task, task, 0); }
    catch (error) { console.error(entry.name, error.message.split('\n')[0]); report.errors++; }
  }
  return report;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const apply = process.argv.slice(2).join(' ') === '--apply';
  const result = sweep(join(homedir(), '.fleet', 'task-evidence'), {
    move: apply ? path => run('/usr/bin/trash', path) : undefined,
  });
  console.log(JSON.stringify({ at: new Date(), apply, ...result }));
  if (result.errors) process.exitCode = 1;
}
