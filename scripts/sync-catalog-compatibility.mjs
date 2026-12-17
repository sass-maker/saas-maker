import { isDeepStrictEqual } from 'node:util';
import { readFile, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { generatedOperationsCatalog, structureCatalog } from './catalog-schema.mjs';

import { fileURLToPath } from 'node:url';
import { catalogPaths } from './catalog-paths.mjs';
import {
  discardStagedCatalogFiles,
  stageCatalogFile,
  withCatalogOperationsLock,
} from './catalog-operations-lock.mjs';

const paths = catalogPaths(fileURLToPath(new URL('../', import.meta.url)));
const check = process.argv.includes('--check');

async function syncOperations() {
  const sourcePath = paths.source;
  const outputPath = paths.operations;
  const source = JSON.parse(await readFile(sourcePath, 'utf8'));
  if (source.catalogSchemaVersion !== 2) throw new Error('Expected structured catalog schema 2');
  const output = generatedOperationsCatalog(source);
  if (!isDeepStrictEqual(structureCatalog(output), source))
    throw new Error('Unmapped source fields: refusing to generate a lossy compatibility view');
  let current;
  try {
    current = JSON.parse(await readFile(outputPath, 'utf8'));
  } catch (error) {
    // A damaged derived file can be regenerated from the validated source.
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  if (!isDeepStrictEqual(current, output)) {
    if (check) throw new Error('Generated operations view is stale; run pnpm catalog:sync');
    const pending = `${outputPath}.${randomUUID()}.pending`;
    const staged = [];
    try {
      await stageCatalogFile(pending, `${JSON.stringify(output, null, 2)}\n`, staged);
      await rename(pending, outputPath);
    } finally {
      await discardStagedCatalogFiles(staged);
    }
  }
  console.log(`Compatibility view matches the one source (${output.projects.length} products)`);
}

if (check) await syncOperations();
else await withCatalogOperationsLock(paths.operations, syncOperations);
