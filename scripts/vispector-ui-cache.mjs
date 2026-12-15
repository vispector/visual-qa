#!/usr/bin/env node

import { createHash, randomUUID } from 'node:crypto';
import { readFile, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { removeLegacyCache, resolveDataDir } from './vispector-data-dir.mjs';

// The cache holds only the compiled replay script (actions.mjs). Test notes
// belong to the spec and are never stored here. The script's first line
// carries the SHA-256 of the spec notes it implements. That hash is the only
// validity check: when the spec's current notes hash differs, the lookup
// deletes the script and reports `stale`, so it can never be replayed again.
const ACTIONS_FILE = 'actions.mjs';
const GENERATION = /^[\da-f-]{36}$/;

const HASH_LINE = /^\/\/ vispector-test-notes-sha256: ([\da-f]{64})\r?\n/;
// Line endings and surrounding whitespace do not change the notes' meaning.
const hashNotes = (notes) =>
  createHash('sha256').update(notes.replace(/\r\n?/g, '\n').trim()).digest('hex');
const withHash = (actions, notes) =>
  `// vispector-test-notes-sha256: ${hashNotes(notes)}\n${actions.replace(HASH_LINE, '')}`;

async function scriptHash(file) {
  try {
    return HASH_LINE.exec(await readFile(file, 'utf8'))?.[1] ?? null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function readEntry(manifest) {
  try {
    return JSON.parse(await readFile(manifest, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function describeEntry(directory, entry, status) {
  if (!GENERATION.test(entry.generation) || typeof entry.targetPath !== 'string') {
    throw new Error('Invalid cache manifest.');
  }
  return {
    status,
    cacheDir: directory,
    revision: entry.revision ?? null,
    notesSha256: entry.notesSha256 ?? null,
    targetPath: entry.targetPath,
    actionsModule: join(directory, entry.generation, ACTIONS_FILE),
  };
}

async function removeEntry(directory, manifest, entry) {
  await rm(manifest, { force: true });
  if (entry && GENERATION.test(entry.generation)) {
    await rm(join(directory, entry.generation), { recursive: true, force: true });
  }
}

async function publishEntry(directory, manifest, previous, { revision, targetPath, notes, actionsModule }) {
  const actions = await readFile(actionsModule, 'utf8');
  if (!actions.trim()) throw new Error('The actions module must be nonempty.');

  const entry = { generation: randomUUID(), revision, notesSha256: hashNotes(notes), targetPath };
  const generation = join(directory, entry.generation);
  const pendingManifest = `${generation}.json`;
  await mkdir(generation, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(generation, ACTIONS_FILE), withHash(actions, notes), { mode: 0o600 });
    await writeFile(pendingManifest, JSON.stringify(entry) + '\n', { mode: 0o600 });

    // An atomic manifest rename publishes the completed script.
    await rename(pendingManifest, manifest);
  } catch (error) {
    await Promise.allSettled([
      rm(generation, { recursive: true, force: true }),
      rm(pendingManifest, { force: true }),
    ]);
    throw error;
  }
  // The replaced script is outdated, including any notes copy an older version stored.
  if (previous && GENERATION.test(previous.generation) && previous.generation !== entry.generation) {
    await rm(join(directory, previous.generation), { recursive: true, force: true });
  }
  return entry;
}

async function readOptions() {
  const { values } = parseArgs({
    options: {
      'data-dir': { type: 'string' },
      'project-id': { type: 'string' },
      'context-path': { type: 'string' },
      'server-url': { type: 'string' },
      revision: { type: 'string' },
      'target-path': { type: 'string' },
      'test-notes': { type: 'string' },
      'actions-module': { type: 'string' },
      refresh: { type: 'boolean' },
    },
  });
  const projectId = values['project-id']?.trim();
  const contextPath = values['context-path']?.trim().replace(/^\/+|\/+$/g, '');
  const testNotes = values['test-notes']?.trim();
  if (!projectId || !contextPath || !testNotes) {
    throw new Error('--project-id, --context-path and --test-notes are required.');
  }
  const notes = await readFile(testNotes, 'utf8');
  if (!notes.trim()) throw new Error('--test-notes must contain the spec test notes.');

  const url = new URL(values['server-url'] ?? process.env.VISPECTOR_API_URL ?? 'http://127.0.0.1:8080');
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Vispector server URL must be an HTTP(S) base URL.');
  }
  const serverUrl = url.href.replace(/\/+$/, '');
  const targetPath = values['target-path'];
  const actionsModule = values['actions-module'];
  // Without --target-path and --actions-module this is a lookup. With them it
  // also publishes the script compiled from these notes.
  const hasSources = [targetPath, actionsModule].some((value) => value !== undefined);
  if (hasSources && ![targetPath, actionsModule].every((value) => value?.trim())) {
    throw new Error('--target-path and --actions-module must be provided together.');
  }
  if (values.refresh && !hasSources) throw new Error('--refresh requires a new target path and actions module.');

  return {
    ...await resolveDataDir({ explicit: values['data-dir'] }), projectId, contextPath, serverUrl, notes,
    revision: values.revision?.trim() || null,
    refresh: values.refresh, hasSources, targetPath, actionsModule,
  };
}

async function run() {
  const options = await readOptions();
  const { dataDir, projectRoot, serverUrl, projectId, contextPath, notes, refresh, hasSources } = options;
  await removeLegacyCache(projectRoot);

  const scope = createHash('sha256').update(JSON.stringify([serverUrl, projectId, contextPath])).digest('hex');
  const directory = join(dataDir, 'cache', scope);
  const manifest = join(directory, 'current.json');
  let entry = await readEntry(manifest);
  let removed = false;

  if (entry) {
    const result = describeEntry(directory, entry, 'hit');
    if (await scriptHash(result.actionsModule) === hashNotes(notes)) {
      if (!refresh) return result;
    } else {
      // Built from other notes, legacy, or incomplete: never replay it.
      await removeEntry(directory, manifest, entry);
      entry = null;
      removed = true;
    }
  }

  if (!hasSources) {
    return removed
      ? { status: 'stale', cacheDir: directory, removed: true }
      : { status: 'miss', cacheDir: directory };
  }
  const published = await publishEntry(directory, manifest, entry, options);
  return describeEntry(directory, published, entry || removed ? 'refreshed' : 'created');
}

try {
  console.log(JSON.stringify(await run()));
} catch (error) {
  console.error(`UI check cache: ${error.message}`);
  process.exitCode = 2;
}
