import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { catalogPaths, publicCatalogSource } from './catalog-paths.mjs';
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
