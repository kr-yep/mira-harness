import { readFile, stat, mkdir, writeFile, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateCatalog } from './catalog.mjs';

const MAX_BYTES = 2 * 1024 * 1024;

export async function loadCatalog(path) {
  if ((await stat(path)).size > MAX_BYTES) throw new Error('catalog cache too large');
  const text = await readFile(path, 'utf8');
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('catalog cache too large');
  return validateCatalog(JSON.parse(text));
}

export async function saveCatalog(path, catalog) {
  validateCatalog(catalog);
  const text = JSON.stringify(catalog, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error('catalog cache too large');
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, text, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}
