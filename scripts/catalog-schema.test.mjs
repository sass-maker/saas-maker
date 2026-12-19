import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { saveCatalog } from './catalog-store.mjs';
import {
  compatibilityCatalog,
  generatedOperationsCatalog,
  structureCatalog,
} from './catalog-schema.mjs';
import { validateFeedbackApplicability } from './capture-policy-validation.mjs';

test('feedback applicability is optional and accepts only the metric status enum', () => {
  assert.doesNotThrow(() => validateFeedbackApplicability(undefined, 'example'));
  for (const applicability of ['applicable', 'not_applicable', 'unknown']) {
    assert.doesNotThrow(() => validateFeedbackApplicability(applicability, 'example'));
  }
  for (const applicability of [null, 'newsletter', 'not-applicable', 'unsupported']) {
    assert.throws(
      () => validateFeedbackApplicability(applicability, 'example'),
      /Invalid feedback applicability: example/
    );
  }
});

test('maintenance writes preserve structured storage and reject stale or unmapped edits', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'catalog-schema-'));
  const path = join(directory, 'projects.json');
  try {
    const original = {
      projects: [
        {
          id: 'example',
          notes: 'Exact owner comment',
          externalDependency: 'retained',
          lifecycle: { status: 'inactive' },
        },
      ],
    };
    const raw = JSON.stringify(structureCatalog(original));
    await writeFile(path, raw);
    const edited = structuredClone(original);
    edited.projects[0].lifecycle.status = 'active';
    await saveCatalog(path, edited, raw);
    const saved = await readFile(path, 'utf8');
    assert.equal(JSON.parse(saved).catalogSchemaVersion, 2);
    assert.deepEqual(compatibilityCatalog(JSON.parse(saved)), edited);
    await assert.rejects(saveCatalog(path, original, raw), /changed while editing/);
    assert.equal(await readFile(path, 'utf8'), saved);
    const unsupported = JSON.parse(saved);
    unsupported.projects[0].ownerNotes.newUnmappedComment = 'Must survive';
    const unsupportedRaw = JSON.stringify(unsupported);
    await writeFile(path, unsupportedRaw);
    await assert.rejects(saveCatalog(path, edited, unsupportedRaw), /Unmapped source fields/);
    assert.equal(await readFile(path, 'utf8'), unsupportedRaw);
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('round-trip preserves comments, conflicting statuses, dependencies and unknown fields', () => {
  const original = {
    _meta: { future: ['untouched'] },
    projects: [
      {
        id: 'example',
        name: 'Example',
        notes: 'My exact words.\n  Including whitespace 🪴',
        ownerNarrative: { message: 'Do not paraphrase', capturedAt: null },
        status: 'local-only',
        lifecycle: { status: 'inactive', shareable: false, resumeCondition: null },
        portfolio: { status: 'active', futureForm: 'paused-experiment', readyToBeShared: true },
        databaseResources: [
          { provider: 'external', state: 'rollback-held', unknown: [null, false, 0, ''] },
        ],
        externalDependencies: { billing: 'owner account', unknown: {} },
        public: { description: 'Distinct public words' },
      },
    ],
    publicDirectory: {
      schemaVersion: 5,
      projects: { example: { makerNote: 'Another exact comment' }, orphan: {} },
    },
    repositoryReview: {
      repositories: [{ originalRepository: 'owner/repo', futureForm: 'paused-experiment' }],
    },
    infrastructure: { projects: { example: { provider: 'kept' } } },
    extraTopLevel: { arbitrary: true },
  };
  const source = structureCatalog(original);
  assert.equal(source.projects[0].ownerNotes.notes, original.projects[0].notes);
  assert.equal(source.projects[0].deployment.status, 'local-only');
  assert.equal(source.projects[0].lifecycle.status, 'inactive');
  assert.equal(source.projects[0].lifecycle.portfolioStatus, 'active');
  assert.deepEqual(compatibilityCatalog(source), original);
  assert.deepEqual(structureCatalog(compatibilityCatalog(source)), source);
});

test('missing, null and empty values remain distinct without adding defaults', () => {
  for (const fields of [
    {},
    { portfolio: {} },
    { lifecycle: null },
    { public: {} },
    { notes: '' },
    { personalUse: false },
  ]) {
    const original = { projects: [{ id: 'example', ...fields }] };
    assert.deepEqual(compatibilityCatalog(structureCatalog(original)), original);
  }
});

test('overlapping owner purposes survive maintenance round trips independently of topic and lifecycle', () => {
  const purposeCategories = ['attention-money-grabber', 'learn-skill-showoff', 'personal-use'];
  const original = {
    projects: [
      {
        id: 'all-three',
        category: 'utility',
        lifecycle: { status: 'active' },
        portfolio: { purposeCategories },
      },
      {
        id: 'attention-only',
        category: 'experimental',
        lifecycle: { status: 'inactive' },
        portfolio: { purposeCategories: ['attention-money-grabber'] },
      },
      { id: 'absent' },
    ],
  };
  const source = structureCatalog(original);
  assert.deepEqual(source.projects[0].classification.purposeCategories, purposeCategories);
  assert.equal(source.projects[0].classification.category, 'utility');
  assert.equal(source.projects[1].lifecycle.status, 'inactive');
  assert.equal(Object.hasOwn(source.projects[2], 'classification'), false);
  assert.deepEqual(compatibilityCatalog(source), original);
});

test('edits in the source drive the legacy consumers without a second classification', () => {
  const source = structureCatalog({
    projects: [
      {
        id: 'example',
        portfolio: { futureForm: 'paused-experiment' },
        lifecycle: { shareable: false },
      },
    ],
  });
  source.projects[0].classification.futureForm = 'personal-tool';
  source.projects[0].sharing.shareable = true;
  const result = compatibilityCatalog(source).projects[0];
  assert.equal(result.portfolio.futureForm, 'personal-tool');
  assert.equal(result.lifecycle.shareable, true);
});

test('optional footer artwork survives both storage directions without defaults', () => {
  const art = {
    src: '/footer-art/example.png',
    width: 2048,
    height: 683,
    alt: 'An original product workshop.',
    focalX: 50,
    focalY: 45,
    credit: 'Original pixel artwork.',
    sha256: 'b'.repeat(64),
  };
  const original = { projects: [{ id: 'example', footerArt: art }, { id: 'absent' }] };
  const source = structureCatalog(original);
  assert.deepEqual(source.projects[0].presentation.footerArt, art);
  assert.equal(Object.hasOwn(source.projects[1], 'presentation'), false);
  assert.deepEqual(compatibilityCatalog(source), original);
  assert.deepEqual(structureCatalog(compatibilityCatalog(source)), source);
  source.projects[0].presentation.footerArt.focalX = 62.5;
  assert.equal(compatibilityCatalog(source).projects[0].footerArt.focalX, 62.5);
  assert.equal(original.projects[0].footerArt.focalX, 50);
  // Storage remains lossless even for invalid optional values; the public
  // projection owns strict publication validation, rather than this mapping.
  for (const footerArt of [null, {}, { future: 'retained exactly' }]) {
    const input = { projects: [{ id: 'example', footerArt }] };
    assert.deepEqual(compatibilityCatalog(structureCatalog(input)), input);
  }
});

test('generated operations identify their exact source without changing canonical data', () => {
  const source = structureCatalog({
    projects: [
      { id: 'tool', systems: { searchConsole: { surfaceUrl: 'https://example.com/a/' } } },
    ],
  });
  const first = generatedOperationsCatalog(source);
  assert.match(first.catalogSourceSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(structureCatalog(first), source);
  assert.equal(compatibilityCatalog(source).catalogSourceSha256, undefined);
  const next = structuredClone(source);
  next.projects[0].systems.searchConsole.surfaceUrl = 'https://example.com/b/';
  assert.notEqual(generatedOperationsCatalog(next).catalogSourceSha256, first.catalogSourceSha256);
});
