import { isDeepStrictEqual } from 'node:util';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { compatibilityCatalog, structureCatalog } from './catalog-schema.mjs';

import { fileURLToPath } from 'node:url';
import { catalogPaths } from './catalog-paths.mjs';
import { withCatalogOperationsLock } from './catalog-operations-lock.mjs';

const paths = catalogPaths(fileURLToPath(new URL('../', import.meta.url)));
const check = process.argv.includes('--check');

function syncOperations() {
  const sourcePath = paths.source;
  const outputPath = paths.operations;
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'));
  if (source.catalogSchemaVersion !== 2) throw new Error('Expected structured catalog schema 2');
  const output = compatibilityCatalog(source);
  if (!isDeepStrictEqual(structureCatalog(output), source))
    throw new Error('Unmapped source fields: refusing to generate a lossy compatibility view');
  const current = existsSync(outputPath) ? JSON.parse(readFileSync(outputPath, 'utf8')) : null;
  if (!isDeepStrictEqual(current, output)) {
    if (check) throw new Error('Generated operations view is stale; run pnpm catalog:sync');
    writeFileSync(outputPath, `${JSON.stringify(output, null, 2)}\n`, { mode: 0o600 });
  }
  console.log(`Compatibility view matches the one source (${output.projects.length} products)`);
}

if (check) syncOperations();
else await withCatalogOperationsLock(paths.operations, syncOperations);
