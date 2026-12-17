import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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
  const files = {
    [join(owner, 'catalog/projects.json')]: {
      catalogSchemaVersion: 2,
      projects: [{ id: project.id, name: project.name }],
      geoIdentities: [identity],
    },
    [join(owner, 'catalog/generated/operations.json')]: {
      projects: [project],
      geoIdentities: [identity],
    },
    [join(owner, 'apps/backend/config/indexnow.json')]: { key: indexKey },
    [join(fleet, 'site-health/apps/backend/config/indexnow.json')]: { key: 'obsolete-synthetic-key' },
    [join(saasMaker, 'catalog/generated/public.json')]: { products: [] },
    [join(saasMaker, 'tooling/config/entity-identity-sources.json')]: { surfaces: [{ id: 'example' }] },
    [join(saasMaker, 'tooling/config/entity-identity-canonical.json')]: { decisions: [] },
  };
  for (const [file, data] of Object.entries(files)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(data, null, 2));
  }
  for (const module of [
    'scripts/catalog-paths.mjs',
    'scripts/catalog-schema.mjs',
    'scripts/catalog-store.mjs',
    'tooling/lib/agent-probe-retry.mjs',
    'tooling/lib/agent-readiness.mjs',
    'tooling/lib/catalog-integrity.mjs',
    'tooling/lib/entity-name-agreement.mjs',
    'tooling/lib/head-parity.mjs',
    'tooling/lib/visibility-projects.mjs',
    'tooling/scripts/entity-identity-apply.mjs',
    'tooling/scripts/entity-identity-diff.mjs',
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
});
