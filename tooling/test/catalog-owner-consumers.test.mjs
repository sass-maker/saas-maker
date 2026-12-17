import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

test('identity and readiness commands use the App Health owner without legacy aliases', (t) => {
  const fleet = realpathSync(mkdtempSync(join(tmpdir(), 'catalog-owner-consumers-')));
  t.after(() => rmSync(fleet, { recursive: true, force: true }));
  const saasMaker = join(fleet, 'saas-maker');
  const owner = join(fleet, 'app-health/local/fleet-owner');
  const indexKey = 'synthetic-indexnow-key';
  const project = {
    id: 'example',
    name: 'Example Product',
    lifecycle: { status: 'active' },
    domains: ['example.com'],
    public: { listing: 'maintained' },
  };
  const identity = { id: 'example', name: 'Example Product', origin: 'https://example.com' };
  const source = join(owner, 'catalog/projects.json');
  const operations = join(owner, 'catalog/generated/operations.json');
  const decisions = join(saasMaker, 'tooling/config/entity-identity-canonical.json');
  const files = {
    [source]: {
      catalogSchemaVersion: 2,
      projects: [
        { id: project.id, name: project.name, presentation: { public: { name: project.name, description: 'Press [ to go back.' } } },
        { id: 'next', name: 'Next Product', presentation: { public: { name: 'Next Product', description: 'A second explanation.' } } },
      ],
      geoIdentities: [identity, { id: 'next', name: 'Next Product' }],
    },
    [operations]: {
      projects: [project],
      geoIdentities: [identity],
    },
    [join(owner, 'apps/backend/config/indexnow.json')]: { key: indexKey },
    [join(fleet, 'site-health/apps/backend/config/indexnow.json')]: { key: 'obsolete-synthetic-key' },
    [join(saasMaker, 'catalog/generated/public.json')]: { schemaVersion: 1, products: [] },
    [join(owner, 'apps/backend/config/footer-surfaces.json')]: {
      schemaVersion: 1,
      updatedAt: '2026-12-17',
      surfaces: [{ id: 'example', kind: 'visual', state: 'required', files: ['app-health/footer.html'] }],
    },
    [join(saasMaker, 'tooling/config/entity-identity-sources.json')]: { surfaces: [{ id: 'example' }] },
    [decisions]: { decisions: [] },
  };
  for (const [file, data] of Object.entries(files)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2));
  }
  writeFileSync(join(fleet, 'app-health/footer.html'), '<script src="/project-strip.js"></script><script src="/ai-chat-footer.js"></script>');
  const alias = join(fleet, 'saas-maker-alias');
  symlinkSync(saasMaker, alias);
  for (const module of [
    'scripts/catalog-operations-lock.mjs',
    'scripts/catalog-paths.mjs',
    'scripts/catalog-schema.mjs',
    'scripts/catalog-store.mjs',
    'scripts/project-collections.mjs',
    'scripts/public-products.mjs',
    'scripts/submission-kits.mjs',
    'scripts/sync-catalog-compatibility.mjs',
    'scripts/sync-fleet-public-products.mjs',
    'packages/fleet-footer/src/artwork.mjs',
    'tooling/lib/agent-probe-retry.mjs',
    'tooling/lib/agent-readiness.mjs',
    'tooling/lib/catalog-integrity.mjs',
    'tooling/lib/entity-name-agreement.mjs',
    'tooling/lib/head-parity.mjs',
    'tooling/lib/visibility-projects.mjs',
    'tooling/scripts/entity-identity-apply.mjs',
    'tooling/scripts/entity-identity-diff.mjs',
    'tooling/scripts/entity-identity-live.mjs',
    'tooling/scripts/footer-source-audit.mjs',
    'tooling/scripts/lib/registry.mjs',
    'tooling/skills/agent-ready/scripts/agent-index-audit.mjs',
  ]) {
    const target = join(saasMaker, module);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(new URL(`../../${module}`, import.meta.url), target);
  }
  const run = (expectedStatus, ...args) => {
    const env = { ...process.env };
    delete env.FLEET_PUBLIC_PRODUCTS_PATH;
    const result = spawnSync(process.execPath, args, { cwd: saasMaker, encoding: 'utf8', env });
    assert.equal(result.status, expectedStatus, result.stdout + result.stderr);
    return result.stdout;
  };
  const diff = JSON.parse(run(0, 'tooling/scripts/entity-identity-diff.mjs', '--no-github', '--json'));
  assert.equal(diff.report[0].identities.registry.name, identity.name);
  assert.match(run(0, 'tooling/scripts/entity-identity-apply.mjs', '--check'), /already matches/);

  const fetchFixture = join(saasMaker, 'fetch.mjs');
  writeFileSync(fetchFixture, `globalThis.fetch = async (url) => {
    const path = new URL(url).pathname;
    if (path === '/llms.txt') return new Response('# Example Product');
    if (path === '/api/ai') return Response.json({ name: 'Example Product' });
    if (path === '/${indexKey}.txt') return new Response('${indexKey}');
    return new Response(null, { status: 404 });
  };`);
  const report = JSON.parse(run(
    1, '--import', fetchFixture, 'tooling/skills/agent-ready/scripts/agent-index-audit.mjs', '--project', 'example', '--json',
  ));
  assert.equal(report.results[0].checks.name_agreement.status, 'pass');
  assert.equal(report.results[0].checks.indexnow_key.status, 'pass');
  for (const [script, ...args] of [
    ['scripts/sync-fleet-public-products.mjs', '--validate'],
    ['tooling/scripts/entity-identity-diff.mjs', '--no-github', '--json'],
    ['tooling/scripts/footer-source-audit.mjs', '--owner-manifest', '--check'],
  ]) {
    const direct = run(0, join(saasMaker, script), ...args);
    assert.ok(direct.trim(), script);
    assert.equal(run(0, join(alias, script), ...args), direct, script);
  }
  const live = 'tooling/scripts/entity-identity-live.mjs';
  const firstLive = run(0, '--import', fetchFixture, join(saasMaker, live), '--json');
  assert.equal(JSON.parse(firstLive)[0].id, 'example');
  assert.equal(run(0, '--import', fetchFixture, join(alias, live), '--json'), firstLive);

  // Both entrances must run the ownership check even when validation alone is allowed.
  writeFileSync(join(saasMaker, 'catalog/projects.json'), '{}');
  for (const entry of [saasMaker, alias]) {
    const result = spawnSync(process.execPath, [join(entry, 'scripts/sync-fleet-public-products.mjs'), '--check'], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /Multiple editable portfolio catalogs/);
  }
  rmSync(join(saasMaker, 'catalog/projects.json'));

  const apply = 'tooling/scripts/entity-identity-apply.mjs';
  const originalIdentity = readFileSync(source, 'utf8');
  writeFileSync(decisions, JSON.stringify({
    decisions: [{ id: 'example', name: 'Example Product' }],
    rules: { registryDescriptionMirrorsPublic: { enabled: true } },
  }));
  const preview = run(0, apply, '--diff');
  assert.match(preview, /Press \[ to go back/);
  assert.match(preview, /A second explanation/);
  assert.equal(readFileSync(source, 'utf8'), originalIdentity);
  assert.match(run(0, apply), /applied/);
  assert.deepEqual(
    JSON.parse(readFileSync(source, 'utf8')).geoIdentities.map(({ description }) => description),
    ['Press [ to go back.', 'A second explanation.'],
  );
  assert.match(run(0, apply), /already matches/);

  writeFileSync(decisions, JSON.stringify({ decisions: [{ id: 'example', name: 'Updated Product', retireNameToAlias: true }] }));
  const originalSource = readFileSync(source, 'utf8');
  const originalOperations = readFileSync(operations, 'utf8');
  assert.match(run(0, apply, '--diff'), /Updated Product/);
  assert.equal(readFileSync(source, 'utf8'), originalSource);
  assert.equal(readFileSync(operations, 'utf8'), originalOperations);

  rmSync(dirname(operations), { recursive: true });
  assert.match(run(0, apply, '--diff'), /Updated Product/);
  assert.equal(readFileSync(source, 'utf8'), originalSource);
  assert.equal(existsSync(operations), false);

  mkdirSync(operations, { recursive: true });
  assert.match(run(1, apply), /^$/);
  assert.equal(readFileSync(source, 'utf8'), originalSource);
  rmSync(dirname(operations), { recursive: true });

  assert.match(run(0, apply), /applied/);
  const updatedSource = readFileSync(source, 'utf8');
  const updatedOperations = readFileSync(operations, 'utf8');
  assert.equal(JSON.parse(updatedSource).projects[0].name, 'Updated Product');
  assert.equal(JSON.parse(updatedOperations).geoIdentities[0].name, 'Updated Product');
  rmSync(operations);
  assert.match(run(0, apply), /already matches/);
  assert.equal(readFileSync(source, 'utf8'), updatedSource);
  assert.equal(readFileSync(operations, 'utf8'), updatedOperations);


  const overlapping = join(saasMaker, 'overlap.mjs');
  writeFileSync(overlapping, `
    import assert from 'node:assert/strict';
    import { spawnSync } from 'node:child_process';
    import { readFile, rm } from 'node:fs/promises';
    import { withCatalogOperationsLock } from './scripts/catalog-operations-lock.mjs';
    import { saveCatalog } from './scripts/catalog-store.mjs';
    const [, , source, operations] = process.argv;
    const raw = await readFile(source, 'utf8');
    const fresh = JSON.parse(await readFile(operations, 'utf8'));
    await rm(operations);
    await withCatalogOperationsLock(operations, async () => {
      const other = spawnSync(process.execPath, ['tooling/scripts/entity-identity-apply.mjs'], { encoding: 'utf8' });
      assert.equal(other.status, 1);
      assert.match(other.stderr, /Another catalog writer is active/);
    });
    const changed = structuredClone(fresh);
    changed.projects[0].name = 'Newer Product';
    await saveCatalog(source, changed, raw);
    await assert.rejects(saveCatalog(source, fresh, raw), /Catalog changed while editing/);
    assert.equal(JSON.parse(await readFile(operations, 'utf8')).projects[0].name, 'Newer Product');
  `);
  assert.equal(run(0, overlapping, source, operations), '');

  const partialWrite = join(saasMaker, 'partial-write.mjs');
  writeFileSync(partialWrite, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const open = fs.open;
    fs.open = async (path, ...args) => {
      const file = await open(path, ...args);
      if (path.includes('operations.json.') && path.endsWith('.pending')) {
        return {
          writeFile: async () => {
            await file.writeFile('{');
            throw new Error('Synthetic ENOSPC during staging');
          },
          close: () => file.close(),
        };
      }
      return file;
    };
    syncBuiltinESMExports();
  `);
  const latestSource = readFileSync(source, 'utf8');
  const latestOperations = readFileSync(operations, 'utf8');
  assert.equal(run(1, '--import', partialWrite, apply), '');
  assert.equal(readFileSync(source, 'utf8'), latestSource);
  assert.equal(readFileSync(operations, 'utf8'), latestOperations);
  assert.ok(readdirSync(dirname(operations)).every((name) => !name.endsWith('.pending')));


  const generator = 'scripts/sync-catalog-compatibility.mjs';
  const previousView = '{"projects":[]}';
  writeFileSync(operations, previousView);
  assert.equal(run(1, '--import', partialWrite, generator), '');
  assert.equal(readFileSync(operations, 'utf8'), previousView);
  assert.ok(readdirSync(dirname(operations)).every((name) => !name.endsWith('.pending')));

  writeFileSync(operations, '{');
  assert.equal(run(1, generator, '--check'), '');
  assert.equal(readFileSync(operations, 'utf8'), '{');
  assert.match(run(0, generator), /Compatibility view matches/);
  assert.deepEqual(JSON.parse(readFileSync(operations, 'utf8')), JSON.parse(latestOperations));

});
