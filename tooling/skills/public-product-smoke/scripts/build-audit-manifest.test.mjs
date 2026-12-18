import { dirname, join, resolve } from 'node:path';
import { catalogPaths } from '../../../../scripts/catalog-paths.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import test from 'node:test';

import {
  AUTH_MODELS,
  buildManifest,
  parsePolicyExclusions,
} from './build-audit-manifest.mjs';

const projects = [
  {
    id: 'fleet-workspace',
    family: 'fleet-workspace',
    authModel: 'public-personalized',
    tier: 'active',
    repo: 'fleet-ops',
    domains: ['sassmaker.com'],
    status: 'live',
    notes: '',
  },
  {
    id: 'pace',
    family: 'pace',
    authModel: 'public-persistent',
    tier: 'focus',
    repo: 'pace',
    domains: ['heypace.app'],
    status: 'live',
    notes: '',
  },
  {
    id: 'protein-index',
    authModel: 'public-persistent',
    tier: 'parked',
    repo: 'protein-index',
    domains: ['protein.example'],
    status: 'live',
    notes: 'Retired; explicit reactivation is required.',
  },
  {
    id: 'truehire',
    authModel: 'public-persistent',
    tier: 'out-of-fleet',
    repo: 'truehire',
    domains: ['truehire.example'],
    status: 'live',
    notes: '',
  },
  {
    id: 'local-only',
    authModel: 'required-user',
    tier: 'active',
    repo: 'local-only',
    domains: [],
    status: 'undeployed',
    notes: '',
  },
];

test('parses the root Out Of Fleet policy section', () => {
  const policy = `# Rules

## Out Of Fleet

- \`truehire\`
- \`open-historia\`

## Another Section
`;
  assert.deepEqual(parsePolicyExclusions(policy), ['truehire', 'open-historia']);
});

test('builds the default live public manifest', () => {
  const manifest = buildManifest({
    projects,
    policyExclusions: ['truehire'],
  });

  assert.deepEqual(
    manifest.products.map((project) => project.id),
    ['fleet-workspace', 'pace'],
  );
  assert.equal(manifest.source, 'supplied-project-list');
  assert.equal(manifest.products[0].maxSurfaces, 6);
  assert.equal(manifest.products[0].authModel, 'public-personalized');
  assert.ok(
    manifest.excluded.find((project) => project.id === 'protein-index').reasons
      .includes('retired or reactivation-only'),
  );
});

test('rejects a missing or unknown auth model for an eligible product', () => {
  assert.throws(
    () =>
      buildManifest({
        projects: [{ ...projects[1], authModel: undefined }],
      }),
    /must declare a valid authModel/,
  );
  assert.throws(
    () =>
      buildManifest({
        projects: [{ ...projects[1], authModel: 'optional' }],
      }),
    /must declare a valid authModel/,
  );
});

test('CLI identifies the selected registry without exposing external override paths', (t) => {
  const external = mkdtempSync(join(tmpdir(), 'private-registry-'));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  const override = join(external, 'private-catalog.json');
  writeFileSync(override, JSON.stringify({ projects: [] }));
  const layouts = [
    {
      source: 'app-health/local/fleet-owner/catalog/projects.json',
      registry: 'app-health/local/fleet-owner/catalog/generated/operations.json',
    },
    {
      source: 'site-health/catalog/projects.json',
      registry: 'site-health/apps/backend/config/projects.json',
    },
    {
      source: 'site-health/catalog/projects.json',
      registry: 'site-health/catalog/generated/operations.json',
    },
    {
      checkout: 'renamed-checkout',
      source: 'renamed-checkout/catalog/projects.json',
      registry: 'renamed-checkout/catalog/generated/operations.json',
      expected: 'saas-maker/catalog/generated/operations.json',
    },
  ];
  for (const { source, registry, checkout = 'saas-maker', expected = registry } of layouts) {
    const fleet = mkdtempSync(join(tmpdir(), 'smoke-provenance-'));
    t.after(() => rmSync(fleet, { recursive: true, force: true }));
    const saasMaker = join(fleet, checkout);
    const write = (path, content) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
    };
    const script = join(saasMaker, 'tooling/skills/public-product-smoke/scripts/build-audit-manifest.mjs');
    mkdirSync(dirname(script), { recursive: true });
    mkdirSync(join(saasMaker, 'scripts'), { recursive: true });
    cpSync(new URL('./build-audit-manifest.mjs', import.meta.url), script);
    cpSync(new URL('../../../../scripts/catalog-paths.mjs', import.meta.url), join(saasMaker, 'scripts/catalog-paths.mjs'));
    write(join(fleet, source), '{}');
    write(join(fleet, registry), JSON.stringify({ projects: [] }));
    write(join(fleet, 'AGENTS.md'), '# Fixture policy');
    const run = (...args) => {
      const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    };
    assert.equal(run().source, expected);
    assert.equal(run('--registry', join(fleet, registry)).source, expected);
    const overridden = run('--registry', override);
    assert.equal(overridden.source, 'registry-override');
    assert.ok(!JSON.stringify(overridden).includes(external));
    assert.ok(!JSON.stringify(overridden).includes('private-catalog.json'));
  }
});

test('the Fleet registry classifies every project and preserves key boundaries', () => {
  const registry = JSON.parse(
    readFileSync(catalogPaths(resolve(import.meta.dirname, '../../../..')).operationsInput, 'utf8'),
  );
  const byId = new Map(
    registry.projects.map((project) => [project.id, project.authModel]),
  );

  assert.ok(
    registry.projects
      .filter((project) => project.status === 'live')
      .every((project) => AUTH_MODELS.has(project.authModel)),
  );
  assert.equal(byId.get('site-health'), 'local-only');
  assert.equal(byId.get('email-manager'), 'required-user');
  assert.equal(byId.get('free-ai'), 'required-service');
  assert.equal(byId.get('app-health'), 'required-service');
  assert.equal(byId.get('knowledge-base'), 'required-service');
  assert.equal(byId.get('starboard'), 'public-personalized');
  assert.equal(byId.get('reader'), 'public-persistent');
});

test('honors explicit Fleet Workspace exclusion and only filters', () => {
  const manifest = buildManifest({
    projects,
    policyExclusions: ['truehire'],
    excludeIds: ['fleet-workspace'],
    onlyIds: ['fleet-workspace', 'pace'],
  });

  assert.deepEqual(
    manifest.products.map((project) => project.id),
    ['pace'],
  );
  assert.ok(
    manifest.excluded.find((project) => project.id === 'fleet-workspace').reasons
      .includes('explicit exclusion'),
  );
});
