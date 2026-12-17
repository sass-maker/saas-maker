import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Use SQLite's process-level lock so an interrupted owner command releases it.
export async function withCatalogOperationsLock(operations, update) {
  const directory = dirname(operations);
  await mkdir(directory, { recursive: true });
  const lock = new DatabaseSync(join(directory, '.operations-write-lock.sqlite'));
  try {
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error.errcode === 5) {
        throw new Error('Another catalog writer is active. Retry after it finishes.', {
          cause: error,
        });
      }
      throw error;
    }
    return await update();
  } finally {
    lock.close();
  }
}
