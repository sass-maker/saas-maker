import { existsSync, realpathSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve the primary Fleet workspace even from an isolated SaaS Maker worktree.
export function primaryFleetRoot(repoRoot) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.status !== 0) return dirname(resolve(repoRoot));
  const checkout = dirname(result.stdout.trim());
  // An embedded SaaS Maker directory can resolve the Fleet repository’s .git.
  return existsSync(join(repoRoot, '.git')) ? dirname(checkout) : checkout;
}

export function catalogPaths(repoRoot, { fleetRoot = primaryFleetRoot(repoRoot) } = {}) {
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
    isolated: existsSync(join(repoRoot, '.git')) && lstatSync(join(repoRoot, '.git')).isFile(),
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

if (
  process.argv[1] &&
  existsSync(process.argv[1]) &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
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
