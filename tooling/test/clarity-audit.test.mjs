import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import {
  ACKNOWLEDGEABLE_CODES,
  auditClarity,
  findRegistryViolations,
  projectCapabilityCoverage,
  validateCapabilityPolicy,
  validateJourneyRegistry,
  validateRegistry,
} from '../scripts/clarity-audit.mjs';

const repositoryRoot = resolve(import.meta.dirname, '..');
const fixtures = join(import.meta.dirname, 'fixtures', 'clarity-audit');
const fleetRoot = join(fixtures, 'fleet');
const cleanSelfRoot = join(fixtures, 'self-clean');
const dirtySelfRoot = join(fixtures, 'self-dirty');
const now = Date.parse('2026-08-30T00:00:00.000Z');

const base = JSON.parse(readFileSync(join(fixtures, 'registry.json'), 'utf8'));
const shipped = JSON.parse(
  readFileSync(join(repositoryRoot, 'config', 'clarity-projects.json'), 'utf8')
);
const capabilityPolicy = JSON.parse(
  readFileSync(join(repositoryRoot, 'config', 'clarity-capabilities.json'), 'utf8')
);
const journeys = JSON.parse(
  readFileSync(join(repositoryRoot, 'config', 'clarity-journeys.json'), 'utf8')
);

function audit(registry, overrides = {}) {
  return auditClarity({
    registry,
    fleetRoot,
    selfRoot: cleanSelfRoot,
    now,
    ...overrides,
  });
}

function codesFor(report, project) {
  return report.findings
    .filter((entry) => entry.project === project)
    .map((entry) => entry.code)
    .sort();
}

test('the shipped registry validates', () => {
  const { valid, problems } = validateRegistry(shipped);
  assert.deepEqual(problems, []);
  assert.equal(valid, true);
  assert.equal(shipped.legacySharedId, 'y39u4kk9oq');
});

test('the shipped capability policy is complete and remains desired state, not provider proof', () => {
  const { valid, problems } = validateCapabilityPolicy(capabilityPolicy);
  assert.deepEqual(problems, []);
  assert.equal(valid, true);
  const coverage = projectCapabilityCoverage(shipped, capabilityPolicy);
  assert.equal(coverage.projects, shipped.projects.length);
  assert.equal(
    coverage.wiredProjects,
    shipped.projects.filter((project) => (project.browserSurfaces ?? []).length > 0).length,
  );
  assert.equal(coverage.capabilities.length, 17);
  assert.equal(coverage.providerVerifiedAssignments, 0);
  assert.ok(coverage.desiredAssignments > 0);
  assert.ok(coverage.blockedAssignments > 0);
});

test('capability policy rejects duplicate ids and unexplained conditional adoption', () => {
  const duplicate = structuredClone(capabilityPolicy);
  duplicate.capabilities.push(structuredClone(duplicate.capabilities[0]));
  assert.match(validateCapabilityPolicy(duplicate).problems.join('\n'), /duplicates capability id recordings/u);

  const unexplained = structuredClone(capabilityPolicy);
  delete unexplained.capabilities.find((item) => item.id === 'ga4').reason;
  assert.match(validateCapabilityPolicy(unexplained).problems.join('\n'), /reason must explain/u);
});

test('the shipped journey registry covers every wired surface with live-root evidence', () => {
  const { valid, problems } = validateJourneyRegistry(journeys, shipped);
  assert.deepEqual(problems, []);
  assert.equal(valid, true);
  assert.equal(
    journeys.projects.length,
    shipped.projects.filter((project) => (project.browserSurfaces ?? []).length > 0).length,
  );
  assert.equal(
    journeys.projects.filter((entry) => entry.state === 'ready').length,
    journeys.projects.length,
  );
  assert.equal(journeys.projects.filter((entry) => entry.state === 'discovery-required').length, 0);
});

test('journey registry rejects invented ready journeys and missing wired products', () => {
  const invented = structuredClone(journeys);
  invented.projects[0].event.name = 'not a stable id';
  assert.match(validateJourneyRegistry(invented, shipped).problems.join('\n'), /event.name/u);

  const missing = structuredClone(journeys);
  missing.projects = missing.projects.filter((entry) => entry.id !== 'anchor');
  assert.match(validateJourneyRegistry(missing, shipped).problems.join('\n'), /missing wired project anchor/u);
});

test('validateRegistry rejects malformed ids, undated debt, and unexplained gaps', () => {
  const badId = structuredClone(base);
  badId.projects[0].clarityId = 'Y6AAAAAAAA';
  assert.match(validateRegistry(badId).problems.join('\n'), /10 lowercase alphanumerics/u);

  const duplicateKey = structuredClone(base);
  duplicateKey.projects.push(structuredClone(base.projects[0]));
  assert.match(validateRegistry(duplicateKey).problems.join('\n'), /duplicates project id alpha/u);

  const unexplained = structuredClone(base);
  delete unexplained.projects[2].reason;
  assert.match(validateRegistry(unexplained).problems.join('\n'), /written justification/u);

  const claimWithoutFile = structuredClone(base);
  claimWithoutFile.projects[0].wiredFiles = [];
  claimWithoutFile.projects[0].browserSurfaces = [];
  assert.match(validateRegistry(claimWithoutFile).problems.join('\n'), /no wired file/u);

  const missingSurfaceContract = structuredClone(base);
  delete missingSurfaceContract.projects[0].browserSurfaces;
  assert.match(validateRegistry(missingSurfaceContract).problems.join('\n'), /browserSurfaces must be an array/u);

  const unsafeSurface = structuredClone(base);
  unsafeSurface.projects[0].wiredFiles = ['../outside.html'];
  unsafeSurface.projects[0].browserSurfaces = [{ kind: 'landing', file: '../outside.html' }];
  assert.match(validateRegistry(unsafeSurface).problems.join('\n'), /safe path relative/u);

  const mismatchedProjection = structuredClone(base);
  mismatchedProjection.projects[0].wiredFiles = ['alpha/other.html'];
  assert.match(validateRegistry(mismatchedProjection).problems.join('\n'), /must exactly match/u);

  const undated = structuredClone(base);
  undated.projects[0].violation = {
    code: 'SHARED_CLARITY_ID',
    reason: 'shares an id with another product and merges its sessions',
    fix: 'give it a project of its own and update this entry',
  };
  assert.match(validateRegistry(undated).problems.join('\n'), /recordedAt must be an ISO date/u);

  const unknownCode = structuredClone(base);
  unknownCode.projects[0].violation = {
    code: 'STALE_ACKNOWLEDGEMENT',
    recordedAt: '2026-08-30',
    reason: 'a stale acknowledgement can never itself be acknowledged away',
    fix: 'remove the record instead of recording it again',
  };
  assert.match(
    validateRegistry(unknownCode).problems.join('\n'),
    new RegExp(`must be one of: ${ACKNOWLEDGEABLE_CODES.join(', ')}`, 'u')
  );

  const noFix = structuredClone(base);
  noFix.projects[0].violation = {
    code: 'SHARED_CLARITY_ID',
    recordedAt: '2026-08-30',
    reason: 'shares an id with another product and merges its sessions',
    fix: 'tbd',
  };
  assert.match(validateRegistry(noFix).problems.join('\n'), /spell out the change/u);
});

test('a clean registry over a matching checkout has nothing to report', () => {
  const report = audit(base);
  assert.deepEqual(report.findings, []);
  assert.deepEqual(report.blocking, []);
  assert.equal(report.summary.verifiedAgainstSource, true);
  assert.equal(report.registry.distinctClarityIds, 2);
  assert.equal(report.registry.noSurface, 1);
});

test('catalog repository paths resolve relocated product surfaces', () => {
  const relocated = structuredClone(base);
  relocated.projects[0].repo = 'relocated';
  relocated.projects[0].wiredFiles = ['relocated/index.html'];
  relocated.projects[0].browserSurfaces = [{ kind: 'landing', file: 'relocated/index.html' }];

  const report = audit(relocated, {
    projectPaths: new Map([['alpha', '../archive/alpha']]),
  });

  assert.deepEqual(report.findings, []);
  assert.equal(report.results.find((entry) => entry.id === 'alpha').files[0].wired, true);

  const sharedSurface = structuredClone(base);
  sharedSurface.projects[1].repo = 'other';
  const directSurface = audit(sharedSurface, {
    projectPaths: new Map([['beta', '../archive/alpha']]),
  });
  assert.deepEqual(directSurface.findings, []);
});

test('catalog-resolved surfaces still fail when the claimed ID is absent', () => {
  const relocated = structuredClone(base);
  relocated.projects[0].repo = 'relocated';
  relocated.projects[0].clarityId = 'y6cccccccc';
  relocated.projects[0].wiredFiles = ['relocated/index.html'];
  relocated.projects[0].browserSurfaces = [{ kind: 'landing', file: 'relocated/index.html' }];

  const report = audit(relocated, {
    projectPaths: new Map([['alpha', '../archive/alpha']]),
  });

  assert.deepEqual(codesFor(report, 'alpha'), ['UNWIRED_CLAIM']);
  assert.match(report.findings.find((entry) => entry.project === 'alpha').message, /y6cccccccc/u);
});

test('a stale direct copy cannot pass when the canonical checkout is missing', () => {
  const report = audit(base, {
    projectPaths: new Map([['alpha', '../archive/missing-alpha']]),
  });

  assert.deepEqual(codesFor(report, 'alpha'), ['UNWIRED_CLAIM']);
});

test('CLI loads canonical repositories.localPath before checking a direct stale copy', () => {
  const result = spawnSync(
    process.execPath,
    [
      join(repositoryRoot, 'scripts', 'clarity-audit.mjs'),
      '--registry', join(fixtures, 'registry-cli.json'),
      '--capabilities', join(fixtures, 'capabilities-cli.json'),
      '--journeys', join(fixtures, 'journeys-cli.json'),
      '--fleet-root', fleetRoot,
      '--projects', join(fixtures, 'catalog-cli.json'),
      '--self-root', cleanSelfRoot,
      '--json',
    ],
    { encoding: 'utf8' }
  );

  assert.equal(result.status, 1);
  assert.match(result.stdout, /claims Clarity project y6aaaaaaaa in alpha\/index\.html, but that ID is not present/u);
});

test('the shipped receipt declares separate landing and browser-app surfaces where required', () => {
  for (const id of ['email-manager', 'motion']) {
    assert.equal(shipped.projects.find((entry) => entry.id === id), undefined);
  }
  for (const id of ['live', 'knowledge-base']) {
    const project = shipped.projects.find((entry) => entry.id === id);
    assert.deepEqual(project.browserSurfaces.map((surface) => surface.kind).sort(), ['browser-app', 'landing']);
  }
  // Pace loads tracking separately on the home page and shared static pages.
  assert.deepEqual(shipped.projects.find((entry) => entry.id === 'pace').browserSurfaces, [
    { kind: 'landing', file: 'pace/website/src/layouts/BaseLayout.astro' },
    { kind: 'landing', file: 'pace/website/src/components/PageTracking.astro' },
  ]);
  // The profile reader is part of cf:build. The old Astro landing overlay is retired.
  assert.deepEqual(shipped.projects.find((entry) => entry.id === 'high-signal').browserSurfaces, [
    { kind: 'combined', file: 'high-signal/apps/web/src/app/layout.tsx' },
    { kind: 'browser-app', file: 'high-signal/apps/reader/src/browser.ts' },
  ]);
  for (const id of ['knowledge-base']) {
    const appSurface = shipped.projects.find((entry) => entry.id === id).browserSurfaces.find((surface) => surface.kind === 'browser-app');
    assert.equal(appSurface.mask, 'root');
  }
});

test('a separately declared browser app cannot pass when only the landing is wired', () => {
  const split = structuredClone(base);
  split.projects[0].wiredFiles.push('alpha/app.html');
  split.projects[0].browserSurfaces.push({ kind: 'browser-app', file: 'alpha/app.html', mask: 'root' });

  const report = audit(split);
  const alphaFindings = report.findings.filter((entry) => entry.project === 'alpha');
  assert.equal(alphaFindings.length, 1);
  assert.equal(alphaFindings[0].code, 'UNWIRED_CLAIM');
  assert.match(alphaFindings[0].message, /alpha\/app\.html/u);
});

test('one Clarity ID claimed by two products is a finding against both', () => {
  const shared = structuredClone(base);
  shared.projects[1].clarityId = 'y6aaaaaaaa';
  shared.projects[1].wiredFiles = [];
  shared.projects[1].browserSurfaces = [];
  shared.projects[1].reason = 'Deliberately left unwired for this fixture so only the sharing is measured.';

  const registryOnly = findRegistryViolations(shared);
  assert.deepEqual(
    registryOnly.map((entry) => [entry.code, entry.project]),
    [
      ['SHARED_CLARITY_ID', 'alpha'],
      ['SHARED_CLARITY_ID', 'beta'],
    ]
  );
  assert.match(registryOnly[0].message, /claimed by 2 products \(alpha, beta\)/u);

  const report = audit(shared);
  assert.equal(report.blocking.length, 2);
  assert.equal(report.summary.byCode.SHARED_CLARITY_ID, 2);
});

test('a dated record on the borrower covers the product it borrowed from', () => {
  const shared = structuredClone(base);
  shared.projects[1].clarityId = 'y6aaaaaaaa';
  shared.projects[1].wiredFiles = [];
  shared.projects[1].browserSurfaces = [];
  shared.projects[1].reason = 'Deliberately left unwired for this fixture so only the sharing is measured.';
  shared.projects[1].violation = {
    code: 'SHARED_CLARITY_ID',
    recordedAt: '2026-08-30',
    reason: 'Beta copied alpha snippet wholesale, so both products record into one Clarity project.',
    fix: 'Create a Clarity project for beta and replace y6aaaaaaaa in its layout.',
  };

  const report = audit(shared);
  assert.equal(report.summary.byCode.SHARED_CLARITY_ID, 2);
  assert.equal(report.summary.acknowledged, 2);
  assert.deepEqual(report.blocking, []);

  const strict = audit(shared, { strict: true });
  assert.equal(strict.blocking.length, 2);
});

test('the retired fleet-wide shared project is a finding wherever it is claimed', () => {
  const legacy = structuredClone(base);
  legacy.projects.push({
    id: 'gamma',
    repo: 'gamma',
    clarityId: 'y39u4kk9oq',
    tag: 'gamma',
    wiredFiles: ['gamma/app.html'],
    browserSurfaces: [{ kind: 'combined', file: 'gamma/app.html' }],
  });

  const report = audit(legacy);
  assert.deepEqual(codesFor(report, 'gamma'), ['LEGACY_SHARED_ID']);
  assert.equal(report.blocking.length, 1);
  assert.match(report.blocking[0].message, /retired fleet-wide shared Clarity project/u);
});

test('the retired ID inside a product that claims a different one is caught from source', () => {
  const drifted = structuredClone(base);
  drifted.projects.push({
    id: 'gamma',
    repo: 'gamma',
    clarityId: 'y6cccccccc',
    tag: 'gamma',
    wiredFiles: ['gamma/app.html'],
    browserSurfaces: [{ kind: 'combined', file: 'gamma/app.html' }],
  });

  const report = audit(drifted);
  assert.deepEqual(codesFor(report, 'gamma'), ['LEGACY_SHARED_ID', 'UNWIRED_CLAIM']);
});

test('a claimed ID that is not in the file it names fails, and a missing file is not a pass', () => {
  const wrong = structuredClone(base);
  wrong.projects[0].clarityId = 'y6zzzzzzzz';
  wrong.projects[1].wiredFiles = ['beta/src/does-not-exist.tsx'];
  wrong.projects[1].browserSurfaces = [{ kind: 'combined', file: 'beta/src/does-not-exist.tsx' }];

  const report = audit(wrong);
  assert.deepEqual(codesFor(report, 'alpha'), ['UNWIRED_CLAIM']);
  assert.match(
    report.findings.find((entry) => entry.project === 'alpha').message,
    /claims Clarity project y6zzzzzzzz in alpha\/index\.html, but that ID is not present/u
  );
  assert.match(
    report.findings.find((entry) => entry.project === 'beta').message,
    /does not exist in this checkout/u
  );
  assert.equal(report.blocking.length, 2);
});

test('a record whose fix has landed goes stale and fails until the receipt is updated', () => {
  const fixed = structuredClone(base);
  fixed.projects[1].violation = {
    code: 'SHARED_CLARITY_ID',
    recordedAt: '2026-08-30',
    reason: 'Recorded while beta still borrowed the alpha Clarity project instead of owning one.',
    fix: 'Create a Clarity project for beta and replace the borrowed ID in its layout.',
  };

  const report = audit(fixed);
  assert.deepEqual(codesFor(report, 'beta'), ['STALE_ACKNOWLEDGEMENT']);
  assert.equal(report.blocking.length, 1);
  assert.equal(report.blocking[0].acknowledged, false);
  assert.match(report.blocking[0].message, /remove the violation record/u);
});

test('the retired ID inside this repository is blocking and cannot be recorded as debt', () => {
  const withRecord = structuredClone(base);
  withRecord.projects[0].violation = {
    code: 'LEGACY_SHARED_ID',
    recordedAt: '2026-08-30',
    reason: 'An attempt to record an in-repository leak as debt someone else has to fix.',
    fix: 'This must not silence the finding, because the file is editable from here.',
  };

  const report = auditClarity({
    registry: withRecord,
    fleetRoot,
    selfRoot: dirtySelfRoot,
    now,
  });
  const self = report.findings.filter((entry) => entry.inThisRepository);
  assert.equal(self.length, 1);
  assert.equal(self[0].acknowledged, false);
  assert.match(self[0].message, /templates\/snippet\.html/u);
  assert.equal(report.blocking.some((entry) => entry.inThisRepository), true);
});

test('a missing Fleet checkout is reported as unverified rather than passed', () => {
  const report = audit(base, { fleetRoot: join(fixtures, 'no-such-fleet') });
  assert.equal(report.summary.verifiedAgainstSource, false);
  assert.match(report.warnings.join('\n'), /validated but not verified against source/u);
  assert.deepEqual(report.blocking, []);
});

test('an unrecorded tagged surface is only found with the opt-in fleet sweep', () => {
  const quiet = audit(base);
  assert.equal(quiet.summary.byCode.UNDECLARED_CLARITY_ID, 0);

  const swept = audit(base, { scanFleet: true });
  const undeclared = swept.findings.filter((entry) => entry.code === 'UNDECLARED_CLARITY_ID');
  assert.deepEqual(
    undeclared.map((entry) => entry.message.split(' ')[0]).sort(),
    ['delta/index.html', 'gamma/app.html']
  );
  assert.equal(
    swept.findings.some(
      (entry) => entry.code === 'LEGACY_SHARED_ID' && entry.message.startsWith('gamma/app.html')
    ),
    true
  );
});

test('a registered id copied outside its canonical checkout still blocks without Git worktree proof', () => {
  const registry = {
    ...base,
    projects: [base.projects.find((entry) => entry.id === 'alpha')],
  };
  const report = auditClarity({
    registry,
    fleetRoot: join(fixtures, 'alternate-fleet'),
    projectPaths: new Map([['alpha', 'alpha']]),
    selfRoot: cleanSelfRoot,
    now,
    scanFleet: true,
  });

  assert.equal(report.blocking.length, 1);
  assert.match(report.blocking[0].message, /alpha-copy\/index\.html/u);
});

test('only a verified Git worktree is exempt; another canonical product sharing that ID still blocks', () => {
  const root = mkdtempSync(join(tmpdir(), 'clarity-worktrees-'));
  try {
    const alpha = join(root, 'alpha');
    mkdirSync(alpha);
    assert.equal(spawnSync('git', ['init', alpha], { encoding: 'utf8' }).status, 0);
    const tag = `<script src="https://www.clarity.ms/tag/${base.projects[0].clarityId}"></script>`;
    writeFileSync(join(alpha, 'index.html'), tag);
    const checkout = join(root, 'alpha-copy');
    mkdirSync(checkout);
    const metadata = join(alpha, '.git/worktrees/alpha-copy');
    mkdirSync(metadata, { recursive: true });
    writeFileSync(join(metadata, 'commondir'), '../..\n');
    writeFileSync(join(metadata, 'HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(checkout, '.git'), `gitdir: ${metadata}\n`);
    writeFileSync(join(metadata, 'gitdir'), `${join(checkout, '.git')}\n`);
    writeFileSync(join(checkout, 'index.html'), tag);
    const registry = { ...base, projects: [base.projects[0]] };
    const input = { registry, fleetRoot: root, selfRoot: cleanSelfRoot, now, scanFleet: true };
    const report = auditClarity(input);
    assert.deepEqual(report.blocking, []);
    assert.match(report.warnings.join('\n'), /alternate checkout/u);
    const crossProduct = auditClarity({ ...input,
      registry: { ...registry, projects: [...registry.projects,
        { id: 'other-product', repo: 'alpha-copy', clarityId: null, wiredFiles: [], browserSurfaces: [], reason: 'unwired' },
      ] },
    });
    assert.equal(crossProduct.blocking.some((entry) => entry.code === 'UNDECLARED_CLARITY_ID'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('omitPrivate counts private repositories without naming them', () => {
  const report = audit(base, {
    omitPrivate: true,
    visibility: new Map([
      ['alpha', 'public'],
      ['beta', 'private'],
      ['epsilon', 'private'],
    ]),
  });
  assert.deepEqual(
    report.results.map((result) => result.id),
    ['alpha']
  );
  assert.equal(report.withheld.projects, 2);
  assert.equal(JSON.stringify(report.results).includes('beta'), false);
});

test('the shipped registry retains distinct resolved IDs and excludes the absorbed Podcast source', () => {
  const violations = shipped.projects.filter((entry) => entry.violation);
  assert.deepEqual(violations, []);

  const resolved = Object.fromEntries(
    shipped.projects
      .filter((entry) => ['high-signal', 'journal', 'live'].includes(entry.id))
      .map((entry) => [entry.id, entry.clarityId])
  );
  assert.deepEqual(resolved, {
    'high-signal': 'ybcgyx9ugh',
    journal: 'ybcifeb3uv',
    live: 'ybcglnzl4t',
  });
  assert.equal(shipped.projects.some((entry) => entry.id === 'on-record'), false);

  const findings = findRegistryViolations(shipped);
  assert.deepEqual(findings, []);
});

test('the snippet template ships no Clarity ID and demands both substitutions', () => {
  const template = readFileSync(join(repositoryRoot, 'templates', 'clarity-snippet.html'), 'utf8');
  assert.equal(template.includes(shipped.legacySharedId), false);
  assert.doesNotMatch(template, /"y[a-z0-9]{9}"/u);
  assert.match(template, /"CLARITY_PROJECT_ID"/u);
  assert.match(template, /"PROJECT_SLUG"/u);
  assert.doesNotMatch(template, /shared Clarity project for the whole fleet/u);

  const bulk = readFileSync(join(repositoryRoot, 'scripts', 'apply-clarity-id.sh'), 'utf8');
  assert.equal(bulk.includes('templates/clarity-snippet.html'), false);
});
