// Where an agent project keeps its local Vispector data: the compiled
// environment (config.json, preflight.sh, signin.mjs) and the replay cache.
//
//   VISPECTOR_DATA_DIR=/abs/path   use this folder
//   otherwise                      <project root>/.vispector-visualqa
//
// The project root is the nearest folder, from the current directory up,
// that already has .vispector-visualqa, else the nearest with .git, else the
// current directory.

import { rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

export const DATA_DIR_NAME = '.vispector-visualqa';
export const DATA_DIR_ENV = 'VISPECTOR_DATA_DIR';
// Replaced by <data dir>/cache.
const LEGACY_CACHE = '.vispector-ui-check-cache';

const exists = async (path) => Boolean(await stat(path).catch(() => null));

async function nearest(from, marker) {
  for (let dir = from; ; dir = dirname(dir)) {
    if (await exists(join(dir, marker))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

export async function findProjectRoot(start = process.cwd()) {
  const from = resolve(start);
  return await nearest(from, DATA_DIR_NAME) ?? await nearest(from, '.git') ?? from;
}

/**
 * Resolve the data folder. `explicit` (a --data-dir value) wins over the
 * environment variable. Returns the folder and the project root, which is
 * the working directory for the preflight.
 */
export async function resolveDataDir({ explicit, start = process.cwd(), env = process.env } = {}) {
  const projectRoot = await findProjectRoot(start);
  const configured = explicit?.trim() || env[DATA_DIR_ENV]?.trim();
  if (configured && !isAbsolute(configured)) {
    throw new Error(`${explicit?.trim() ? '--data-dir' : DATA_DIR_ENV} must be an absolute path.`);
  }
  return { dataDir: configured ? resolve(configured) : join(projectRoot, DATA_DIR_NAME), projectRoot };
}

/** Delete the pre-.vispector-visualqa cache folder in the project root. */
export async function removeLegacyCache(projectRoot) {
  const legacy = join(projectRoot, LEGACY_CACHE);
  if (!await exists(legacy)) return null;
  await rm(legacy, { recursive: true, force: true });
  return legacy;
}
