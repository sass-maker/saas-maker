import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

function gitLayout(repoRoot) {
  const result = spawnSync(
    'git',
    [
      'rev-parse',
      '--path-format=absolute',
      '--show-toplevel',
      '--git-common-dir',
      '--absolute-git-dir',
    ],
    {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 5_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }
  );
  if (result.status !== 0) return null;
  const [checkout, commonDir, gitDir] = result.stdout.trimEnd().split('\n');
  return { checkout, commonDir, gitDir };
}

function hasLinkedWorktreeMarker(repoRoot) {
  let directory = existsSync(repoRoot) ? realpathSync(repoRoot) : resolve(repoRoot);
  while (true) {
    const marker = join(directory, '.git');
    if (existsSync(marker)) return lstatSync(marker).isFile();
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

// Resolve the primary Fleet workspace even from an isolated SaaS Maker worktree.
export function primaryFleetRoot(repoRoot, layout = gitLayout(repoRoot)) {
  if (!layout) return dirname(resolve(repoRoot));
  const primaryCheckout = dirname(layout.commonDir);
  return layout.checkout === realpathSync(repoRoot) ? dirname(primaryCheckout) : primaryCheckout;
}

export function catalogPaths(repoRoot, { fleetRoot } = {}) {
  const layout = gitLayout(repoRoot);
  fleetRoot ??= primaryFleetRoot(repoRoot, layout);
  const appHealthRoot = join(fleetRoot, 'app-health/local/fleet-owner');
  const siteHealthRoot = join(fleetRoot, 'site-health');
  const appHealthSource = join(appHealthRoot, 'catalog/projects.json');
  const siteHealthSource = join(siteHealthRoot, 'catalog/projects.json');
  const primarySaaSMakerSource = join(fleetRoot, 'saas-maker/catalog/projects.json');
  const localSaaSMakerSource = join(repoRoot, 'catalog/projects.json');
  const sources = [
    appHealthSource,
    siteHealthSource,
    primarySaaSMakerSource,
    localSaaSMakerSource,
  ].filter(existsSync);
  if (new Set(sources.map((path) => realpathSync(path))).size > 1) {
    throw new Error(
      'Multiple editable portfolio catalogs found. Keep one canonical source and use compatibility symlinks at the other paths.'
    );
  }
  const source = sources[0] ?? siteHealthSource;
  const ownerRoot = source === appHealthSource ? appHealthRoot : siteHealthRoot;
  const catalogRoot = dirname(source);
  const ownerConfig = join(ownerRoot, 'apps/backend/config');
  const operations = join(catalogRoot, 'generated/operations.json');
  const compatibility = join(ownerConfig, 'projects.json');
  const provenancePath = source === localSaaSMakerSource ? primarySaaSMakerSource : source;
  const sourceProvenance = relative(fleetRoot, provenancePath).split(sep).join('/');
  return {
    fleetRoot,
    isolated: layout ? layout.gitDir !== layout.commonDir : hasLinkedWorktreeMarker(repoRoot),
    siteHealthRoot,
    source,
    sourceProvenance,
    ownerConfig,
    operations,
    operationsInput:
      source === appHealthSource || existsSync(operations) ? operations : compatibility,
    repositoryTable: join(catalogRoot, 'generated/repository-classifications.md'),
    compatibility,
  };
}

export function fleetCatalogPaths(repoRoot, fleetRoot) {
  if (fleetRoot === undefined) return catalogPaths(repoRoot);
  const selectedRoot = resolve(fleetRoot);
  return catalogPaths(join(selectedRoot, 'saas-maker'), { fleetRoot: selectedRoot });
}

export function publicCatalogSource(paths, override) {
  if (override === undefined) return paths.source;
  const input = resolve(override);
  if (!existsSync(paths.source)) return input;
  if (!existsSync(input) || realpathSync(input) !== realpathSync(paths.source)) {
    throw new Error(
      'FLEET_PUBLIC_PRODUCTS_PATH must reference the canonical portfolio catalog when one exists.'
    );
  }
  return paths.source;
}

export function isMainModule(moduleUrl) {
  const entry = process.argv[1];
  return Boolean(
    entry && existsSync(entry) && moduleUrl === pathToFileURL(realpathSync(entry)).href
  );
}

if (isMainModule(import.meta.url)) {
  const [query, root] = process.argv.slice(2);
  const repoRoot = resolve(import.meta.dirname, '..');
  if (query === '--fleet-root' && !root) {
    console.log(primaryFleetRoot(repoRoot));
  } else if (query === '--operations' && root) {
    console.log(fleetCatalogPaths(repoRoot, root).operationsInput);
  } else {
    throw new Error('Usage: catalog-paths.mjs --fleet-root | --operations <fleet-root>');
  }
}
