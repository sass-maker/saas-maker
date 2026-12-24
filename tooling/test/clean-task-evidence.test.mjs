import { execFileSync } from "node:child_process";
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sweep } from '../scripts/clean-task-evidence.mjs';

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
  mkdirSync(join(path, 'checkouts', 'unknown'));
  assert.deepEqual(sweep(root, idle).eligible, []);
});

test('unignored evidence is ineligible without a scan error', { skip: process.platform !== 'darwin' }, () => {
  const { root, source } = fixture();
  execFileSync('/usr/bin/git', ['-C', source, 'init', '-q']);
  assert.deepEqual(sweep(root, idle), { eligible: [], moved: [], errors: 0 });
});
