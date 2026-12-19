import { readFile, realpath, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  compatibilityCatalog,
  generatedOperationsCatalog,
  structureCatalog,
} from './catalog-schema.mjs';

import { fileURLToPath } from 'node:url';
import { catalogPaths } from './catalog-paths.mjs';
import {
  discardStagedCatalogFiles,
  stageCatalogFile,
  withCatalogOperationsLock,
} from './catalog-operations-lock.mjs';

const paths = catalogPaths(fileURLToPath(new URL('../', import.meta.url)));
const canonical = paths.source;
const generated = paths.operations;

// Existing maintenance commands may work against the old in-memory shape, but
// must write back to the structured source. Refuse writes to a generated alias.
export async function saveCatalog(path, legacy, expectedRaw) {
  const resolved = await realpath(path);
  const generatedPath = await realpath(generated).catch(() => null);
  if (resolved === generatedPath)
    throw new Error('Generated catalog is read-only; edit the Fleet owner’s catalog/projects.json');
  const writeOperations = resolved === (await realpath(canonical).catch(() => null));
  const update = () => commitCatalog(resolved, legacy, expectedRaw, writeOperations);
  return writeOperations ? withCatalogOperationsLock(generated, update) : update();
}

async function commitCatalog(resolved, legacy, expectedRaw, writeOperations) {
  const current = await readFile(resolved, 'utf8');
  if (current !== expectedRaw)
    throw new Error('Catalog changed while editing; reload before saving');
  const original = JSON.parse(current);
  const wasStructured = original.catalogSchemaVersion === 2;
  if (
    wasStructured &&
    !isDeepStrictEqual(structureCatalog(compatibilityCatalog(original)), original)
  )
    throw new Error('Unmapped source fields; refusing to discard data while saving');
  const input = { ...legacy };
  if (wasStructured) delete input.catalogSourceSha256;
  const next = wasStructured ? structureCatalog(input) : input;
  if (!isDeepStrictEqual(compatibilityCatalog(next), input))
    throw new Error('Lossy catalog write refused');
  const renderedSource = `${JSON.stringify(next, null, 2)}\n`;
  const writeSource = !isDeepStrictEqual(original, next);
  const transaction = randomUUID();
  const pendingSource = `${resolved}.${transaction}.pending`;
  const pendingOperations = `${generated}.${transaction}.pending`;
  const staged = [];

  try {
    if (writeOperations) {
      const renderedOperations = `${JSON.stringify(generatedOperationsCatalog(next), null, 2)}\n`;
      const currentOperations = await readFile(generated, 'utf8').catch((error) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (currentOperations !== renderedOperations) {
        await stageCatalogFile(pendingOperations, renderedOperations, staged);
      }
    }
    if (writeSource) {
      await stageCatalogFile(pendingSource, renderedSource, staged);
    }
    if ((await readFile(resolved, 'utf8')) !== expectedRaw)
      throw new Error('Catalog changed while editing; reload before saving');
    if (writeSource) await rename(pendingSource, resolved);
    if (staged.includes(pendingOperations)) {
      try {
        await rename(pendingOperations, generated);
      } catch (error) {
        if (writeSource && (await readFile(resolved, 'utf8')) === renderedSource) {
          const rollback = `${pendingSource}.rollback`;
          await stageCatalogFile(rollback, current, staged);
          await rename(rollback, resolved);
        }
        throw error;
      }
    }
  } finally {
    await discardStagedCatalogFiles(staged);
  }
}
