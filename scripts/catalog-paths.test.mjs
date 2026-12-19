import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  catalogPaths,
  fleetCatalogPaths,
  primaryFleetRoot,
  publicCatalogSource,
} from './catalog-paths.mjs';
import { fileURLToPath } from 'node:url';
import { loadRegistry } from '../tooling/scripts/lib/registry.mjs';

function workspace(t) {
  const fleetRoot = mkdtempSync(join(tmpdir(), 'portfolio-ownership-'));
  t.after(() => rmSync(fleetRoot, { recursive: true, force: true }));
  const repoRoot = join(fleetRoot, 'saas-maker');
  const owner = join(fleetRoot, 'site-health/catalog/projects.json');
  const appHealth = join(fleetRoot, 'app-health/local/fleet-owner');
  mkdirSync(join(repoRoot, 'catalog'), { recursive: true });
  mkdirSync(join(fleetRoot, 'site-health/catalog'), { recursive: true });
  mkdirSync(join(appHealth, 'catalog'), { recursive: true });
  return { fleetRoot, repoRoot, owner, appHealth };
}

test('private catalog and operational outputs resolve to Site Health', (t) => {
  const { fleetRoot, repoRoot, owner } = workspace(t);
  writeFileSync(owner, '{}');
  const paths = catalogPaths(repoRoot, { fleetRoot });
  assert.equal(paths.source, owner);
  assert.equal(paths.operations, join(fleetRoot, 'site-health/catalog/generated/operations.json'));
  assert.equal(
    paths.repositoryTable,
    join(fleetRoot, 'site-health/catalog/generated/repository-classifications.md')
  );
  assert.equal(
    paths.compatibility,
    join(fleetRoot, 'site-health/apps/backend/config/projects.json')
  );
});

test('legacy alias continues to address one editable source', (t) => {
  const { fleetRoot, repoRoot, owner } = workspace(t);
  writeFileSync(owner, '{}');
  symlinkSync(owner, join(repoRoot, 'catalog/projects.json'));
  assert.equal(catalogPaths(repoRoot, { fleetRoot }).source, owner);
});

test('a second editable catalog fails closed instead of silently diverging', (t) => {
  const { fleetRoot, repoRoot, owner } = workspace(t);
  writeFileSync(owner, '{}');
  writeFileSync(join(repoRoot, 'catalog/projects.json'), '{}');
  assert.throws(
    () => catalogPaths(repoRoot, { fleetRoot }),
    /Multiple editable portfolio catalogs/
  );
});

test('standalone legacy tooling remains usable until its source is transferred', (t) => {
  const { fleetRoot, repoRoot } = workspace(t);
  const legacy = join(repoRoot, 'catalog/projects.json');
  writeFileSync(legacy, '{}');
  assert.equal(catalogPaths(repoRoot, { fleetRoot }).source, legacy);
});

test('App Health owns the relocated catalog and generated outputs through legacy aliases', (t) => {
  const { fleetRoot, repoRoot, owner, appHealth } = workspace(t);
  const relocated = join(appHealth, 'catalog/projects.json');
  writeFileSync(relocated, '{}');
  symlinkSync(relocated, owner);
  symlinkSync(owner, join(repoRoot, 'catalog/projects.json'));

  const paths = catalogPaths(repoRoot, { fleetRoot });
  assert.equal(paths.source, relocated);
  assert.equal(paths.operations, join(appHealth, 'catalog/generated/operations.json'));
  assert.equal(
    paths.repositoryTable,
    join(appHealth, 'catalog/generated/repository-classifications.md')
  );
  assert.equal(paths.compatibility, join(appHealth, 'apps/backend/config/projects.json'));
});

test('the relocated catalog refuses an independent source at either compatibility path', (t) => {
  for (const legacySiteHealth of [true, false]) {
    const { fleetRoot, repoRoot, owner, appHealth } = workspace(t);
    writeFileSync(join(appHealth, 'catalog/projects.json'), '{}');
    writeFileSync(legacySiteHealth ? owner : join(repoRoot, 'catalog/projects.json'), '{}');
    assert.throws(() => catalogPaths(repoRoot, { fleetRoot }), /editable portfolio catalog/i);
  }
});

test('public fixtures can supply a source only when no canonical catalog exists', (t) => {
  const { fleetRoot, repoRoot, owner, appHealth } = workspace(t);
  const resolvePaths = () => catalogPaths(repoRoot, { fleetRoot });
  const override = join(fleetRoot, 'fixture.json');
  writeFileSync(override, '{}');
  assert.equal(publicCatalogSource(resolvePaths(), override), override);
  const relocated = join(appHealth, 'catalog/projects.json');
  writeFileSync(relocated, '{}');
  assert.throws(
    () => publicCatalogSource(resolvePaths(), override),
    /must reference the canonical/
  );
  symlinkSync(relocated, owner);
  assert.equal(publicCatalogSource(resolvePaths(), owner), relocated);
  writeFileSync(join(repoRoot, 'catalog/projects.json'), '{}');
  assert.throws(
    () => publicCatalogSource(resolvePaths(), owner),
    /Multiple editable portfolio catalogs/
  );
});

test('fresh App Health writes generate the operations and classification views behind legacy aliases', (t) => {
  const { fleetRoot, repoRoot, owner, appHealth } = workspace(t);
  const source = join(appHealth, 'catalog/projects.json');
  writeFileSync(
    source,
    JSON.stringify({
      catalogSchemaVersion: 2,
      projects: [
        {
          id: 'example',
          lifecycle: { status: 'active' },
          deployment: { domains: ['example.com'] },
          presentation: { public: { listing: 'maintained' } },
        },
      ],
      repositoryReview: {
        scope: 'Synthetic cohort',
        repositories: Array.from({ length: 82 }, (_, i) => ({
          originalRepository: `example/repo-${i}`,
          currentRepository: `example/repo-${i}`,
          futureForm: 'support-tool',
        })),
      },
    })
  );

  const paths = catalogPaths(repoRoot, { fleetRoot });
  mkdirSync(paths.ownerConfig, { recursive: true });
  symlinkSync('../../../catalog/generated/operations.json', paths.compatibility);
  const siteConfig = join(fleetRoot, 'site-health/apps/backend/config');
  mkdirSync(siteConfig, { recursive: true });
  writeFileSync(join(siteConfig, 'projects.json'), '{"projects":[]}');
  assert.throws(() => loadRegistry(undefined, undefined, { fleetRoot }), /Missing canonical/);

  const scripts = ['sync-catalog-compatibility.mjs', 'generate-repository-classifications.mjs'];
  mkdirSync(join(repoRoot, 'scripts'));
  for (const script of [
    ...scripts,
    'catalog-paths.mjs',
    'catalog-schema.mjs',
    'catalog-operations-lock.mjs',
    'check-catalog-source.mjs',
  ]) {
    cpSync(new URL(script, import.meta.url), join(repoRoot, 'scripts', script));
  }
  const run = (script, ...args) =>
    spawnSync(process.execPath, [join(repoRoot, 'scripts', script), ...args], { encoding: 'utf8' });

  for (const script of scripts) {
    assert.equal(run(script, '--check').status, 1);
    assert.equal(existsSync(dirname(paths.operations)), false);
    const result = run(script);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(run(script, '--check').status, 0);
    if (script === scripts[0]) {
      // Give the table writer the same empty starting condition as the operations writer.
      rmSync(dirname(paths.operations), { recursive: true });
    }
  }
  const compatibilityRun = run(scripts[0]);
  assert.equal(compatibilityRun.status, 0, compatibilityRun.stderr);
  const sourceCheck = run('check-catalog-source.mjs');
  assert.equal(sourceCheck.status, 0, sourceCheck.stderr);

  symlinkSync(source, owner);
  symlinkSync(dirname(paths.operations), join(dirname(owner), 'generated'));
  rmSync(join(siteConfig, 'projects.json'));
  symlinkSync(paths.compatibility, join(siteConfig, 'projects.json'));
  assert.equal(
    readFileSync(join(siteConfig, 'projects.json'), 'utf8'),
    readFileSync(paths.operations, 'utf8')
  );
  const legacyTable = readFileSync(
    join(dirname(owner), 'generated/repository-classifications.md'),
    'utf8'
  );
  assert.ok(legacyTable.includes(`Generated from \`${paths.sourceProvenance}\`.`));
  assert.deepEqual(loadRegistry(undefined, undefined, { fleetRoot }).products, [
    { id: 'example', name: 'example', url: 'https://example.com' },
  ]);
});

test('scoreboard review forwards to the canonical or retained legacy implementation', (t) => {
  const layouts = [
    { canonical: true, legacy: false, selected: 'canonical' },
    { canonical: false, legacy: true, selected: 'legacy' },
    { canonical: true, legacy: true, selected: 'canonical' },
    { canonical: false, legacy: false, selected: null },
  ];
  const args = ['--date', '2026-12-18', '--note', 'argument with spaces'];
  for (const { canonical, legacy, selected } of layouts) {
    const { fleetRoot, repoRoot, appHealth } = workspace(t);
    const scripts = join(repoRoot, 'scripts');
    mkdirSync(scripts);
    for (const module of ['catalog-paths.mjs', 'create-scoreboard-review.mjs']) {
      cpSync(new URL(module, import.meta.url), join(scripts, module));
    }
    for (const [enabled, owner, identity, exitCode] of [
      [canonical, appHealth, 'canonical', 7],
      [legacy, join(fleetRoot, 'site-health'), 'legacy', 9],
    ]) {
      if (!enabled) continue;
      const target = join(owner, 'scripts/create-scoreboard-review.mjs');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(
        target,
        `console.log(JSON.stringify({ owner: '${identity}', args: process.argv.slice(2) })); process.exitCode = ${exitCode};`
      );
    }
    const result = spawnSync(
      process.execPath,
      [join(scripts, 'create-scoreboard-review.mjs'), ...args],
      { encoding: 'utf8' }
    );
    if (selected === null) {
      assert.equal(result.status, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /App Health/);
    } else {
      assert.equal(result.status, selected === 'canonical' ? 7 : 9, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), { owner: selected, args });
    }
  }
});

test('linked worktrees respect the primary SaaS Maker source and the selected external workspace', (t) => {
  const { fleetRoot, repoRoot } = workspace(t);
  const checkout = join(fleetRoot, 'linked');
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  git('init');
  git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-m',
    'fixture'
  );
  git('worktree', 'add', '--detach', checkout, 'HEAD');
  const primary = join(repoRoot, 'catalog/projects.json');
  const local = join(checkout, 'catalog/projects.json');
  mkdirSync(dirname(local));
  writeFileSync(primary, '{}');
  const external = workspace(t);
  const externalSource = join(external.appHealth, 'catalog/projects.json');
  writeFileSync(externalSource, '{}');
  assert.equal(fleetCatalogPaths(checkout, external.fleetRoot).source, externalSource);

  const paths = catalogPaths(checkout);
  assert.equal(paths.sourceProvenance, 'saas-maker/catalog/projects.json');
  assert.throws(() => publicCatalogSource(paths, externalSource), /must reference the canonical/);
  symlinkSync(primary, local);
  assert.equal(catalogPaths(checkout).sourceProvenance, paths.sourceProvenance);
  rmSync(local);
  writeFileSync(local, '{}');
  assert.throws(() => catalogPaths(checkout), /Multiple editable portfolio catalogs/);

  writeFileSync(join(external.repoRoot, 'catalog/projects.json'), '{}');
  assert.throws(
    () => fleetCatalogPaths(checkout, external.fleetRoot),
    /Multiple editable portfolio catalogs/
  );
});

test('the catalog CLI works through directory aliases and in an embedded Fleet Git layout', (t) => {
  const { fleetRoot, repoRoot, appHealth } = workspace(t);
  const packageDir = join(repoRoot, 'scripts');
  const script = join(packageDir, 'catalog-paths.mjs');
  const alias = join(fleetRoot, 'alias');
  mkdirSync(packageDir);
  symlinkSync(packageDir, alias);
  cpSync(new URL('catalog-paths.mjs', import.meta.url), script);
  const created = spawnSync('git', ['init', fleetRoot], { encoding: 'utf8' });
  assert.equal(created.status, 0, created.stderr);
  assert.equal(primaryFleetRoot(repoRoot), realpathSync(fleetRoot));
  writeFileSync(join(appHealth, 'catalog/projects.json'), '{}');
  const output = spawnSync(
    process.execPath,
    [join(alias, 'catalog-paths.mjs'), '--operations', fleetRoot],
    { encoding: 'utf8' }
  );
  assert.equal(output.status, 0, output.stderr);
  assert.equal(output.stdout.trim(), join(appHealth, 'catalog/generated/operations.json'));
});

test('deploy health validates the App Health operations document with Cloudflare checks disabled', (t) => {
  const { fleetRoot, appHealth } = workspace(t);
  writeFileSync(join(appHealth, 'catalog/projects.json'), '{}');
  const script = new URL('../tooling/scripts/deploy-health.sh', import.meta.url);
  const bin = join(fleetRoot, 'bin');
  const calls = join(fleetRoot, 'wrangler-arguments');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'wrangler'),
    '#!/bin/sh\nprintf "%s\n" "$*" >> "$WRANGLER_CALLS"\n[ "$1" = whoami ]\n',
    { mode: 0o755 }
  );
  const run = (flags, ...args) =>
    spawnSync(
      'bash',
      [fileURLToPath(script), '--root', fleetRoot, '--no-github', ...flags, ...args],
      {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WRANGLER_CALLS: calls },
      }
    );
  const standards = ['--no-cloudflare'];
  const cloudflare = ['--no-standards'];
  const missing = run(standards);
  assert.equal(missing.status, 1, missing.stdout);
  assert.match(missing.stderr, /Fleet operations catalog is missing or invalid/);
  const override = join(fleetRoot, 'override.json');
  writeFileSync(override, '{}');
  assert.equal(run(standards, '--targets', override).status, 1);
  const live = {
    id: 'worker',
    status: 'live',
    deployKind: 'worker',
    deployTargets: [{ kind: 'worker', name: 'fixture' }],
  };
  for (const invalid of [
    '{"projects":[]}{"projects":[]}',
    JSON.stringify({ projects: [3, live] }),
    JSON.stringify({ projects: [{ id: 'malformed', deployTargets: false }, live] }),
    JSON.stringify({ projects: [{ id: 'malformed', deployTargets: [{ kind: 'worker' }] }, live] }),
    JSON.stringify({
      catalogSchemaVersion: 2,
      projects: [{ id: 'worker', deployment: { kind: 'worker', status: 'live' } }],
    }),
    JSON.stringify({ projects: [{ id: 'malformed', deployKind: 'worker', status: 'live' }, live] }),
    JSON.stringify({
      projects: [{ id: 'malformed', deployKind: 'worker+pages', status: 'live' }, live],
    }),
    JSON.stringify({
      projects: [{ ...live, deployTargets: [{ kind: 'workers', name: 'fixture' }] }, live],
    }),
    JSON.stringify({ projects: [{ ...live, deployKind: undefined }, live] }),
    JSON.stringify({
      projects: [{ ...live, deployTargets: [{ id: '', kind: 'worker', name: 'fixture' }] }, live],
    }),
    JSON.stringify({ projects: [{ ...live, deployTargets: null, cfProject: 'fixture,  ' }, live] }),
  ]) {
    writeFileSync(override, invalid);
    const outcome = run(cloudflare, '--targets', override);
    assert.equal(outcome.status, 1, outcome.stdout + outcome.stderr);
    assert.match(outcome.stderr, /Fleet operations catalog is missing or invalid/);
  }
  assert.equal(existsSync(calls), false);
  writeFileSync(override, JSON.stringify({ projects: [live] }));
  assert.equal(run(standards, '--targets', override).status, 0);
  const dispatch = run(cloudflare, '--targets', override);
  assert.equal(dispatch.status, 1, dispatch.stdout + dispatch.stderr);
  assert.match(readFileSync(calls, 'utf8'), /^whoami\ndeployments list --name fixture --json\n$/);
  const output = join(appHealth, 'catalog/generated/operations.json');
  mkdirSync(dirname(output));
  writeFileSync(output, '{"projects":[]}');
  const valid = run(standards);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.match(valid.stdout, /Failures: 0/);
});
