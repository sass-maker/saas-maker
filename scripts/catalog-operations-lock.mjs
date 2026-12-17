import { mkdir, open, unlink } from 'node:fs/promises';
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

export async function stageCatalogFile(path, content, staged) {
  const file = await open(path, 'wx', 0o600);
  staged.push(path);
  try {
    await file.writeFile(content);
  } finally {
    await file.close();
  }
}

export async function discardStagedCatalogFiles(staged) {
  await Promise.all(
    staged.map((file) =>
      unlink(file).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      })
    )
  );
}
