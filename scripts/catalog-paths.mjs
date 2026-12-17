import { existsSync, realpathSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';

// Resolve the primary Fleet workspace even from an isolated SaaS Maker worktree.
export function primaryFleetRoot(repoRoot) {
  const result = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: 5_000,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  return result.status === 0 ? dirname(dirname(result.stdout.trim())) : dirname(resolve(repoRoot));
}

export function catalogPaths(repoRoot, { fleetRoot = primaryFleetRoot(repoRoot) } = {}) {
  const appHealthRoot = join(fleetRoot, 'app-health/local/fleet-owner');
  const siteHealthRoot = join(fleetRoot, 'site-health');
  const appHealthSource = join(appHealthRoot, 'catalog/projects.json');
  const siteHealthSource = join(siteHealthRoot, 'catalog/projects.json');
  const legacySource = join(repoRoot, 'catalog/projects.json');
  const sources = [appHealthSource, siteHealthSource, legacySource].filter(existsSync);
  if (new Set(sources.map((path) => realpathSync(path))).size > 1) {
    throw new Error(
      'Multiple editable portfolio catalogs found. Keep one canonical source and use compatibility symlinks at the other paths.'
    );
  }
  const source = sources[0] ?? siteHealthSource;
  const ownerRoot = source === appHealthSource ? appHealthRoot : siteHealthRoot;
  const catalogRoot = dirname(source);
  return {
    fleetRoot,
    isolated: existsSync(join(repoRoot, '.git')) && lstatSync(join(repoRoot, '.git')).isFile(),
    siteHealthRoot,
    source,
    operations: join(catalogRoot, 'generated/operations.json'),
    repositoryTable: join(catalogRoot, 'generated/repository-classifications.md'),
    compatibility: join(ownerRoot, 'apps/backend/config/projects.json'),
  };
}
