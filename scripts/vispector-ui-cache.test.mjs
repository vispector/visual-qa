import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('./vispector-ui-cache.mjs', import.meta.url));

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'vispector-cache-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  // The shell runs elsewhere; the cache must still land in the app checkout.
  const cwd = join(root, 'workspace');
  const app = join(root, 'app');
  await Promise.all([mkdir(cwd), mkdir(app)]);

  const notesFile = join(cwd, 'notes.md');
  const actionFile = join(cwd, 'action.mjs');
  const sources = ['--target-path', '/start', '--actions-module', actionFile];
  const prepare = async (version, notes = version) => {
    await Promise.all([
      writeFile(notesFile, notes),
      writeFile(actionFile, `export async function runActions() { return "${version}"; }\n`),
    ]);
  };
  const lookup = async (args = [], { project = 'project-a', server = 'http://localhost:8080', context = 'settings/team', dataDir = join(app, '.vispector-visualqa') } = {}) => {
    const { stdout } = await exec(process.execPath, [
      cli, '--data-dir', dataDir, '--server-url', server, '--project-id', project, '--context-path', context,
      '--test-notes', notesFile, ...args,
    ], { cwd });
    return JSON.parse(stdout);
  };

  return { cwd, app, sources, prepare, lookup, notesFile };
}

async function assertScript(entry, version) {
  assert.equal(entry.testNotes, undefined);
  assert.deepEqual(await readdir(dirname(entry.actionsModule)), ['actions.mjs']);
  assert.match(await readFile(entry.actionsModule, 'utf8'), new RegExp(`"${version}"`));
  assert.equal(entry.targetPath, '/start');
}

test('creates the script in the app checkout and reuses it while the notes hash matches', async (t) => {
  const { cwd, app, sources, prepare, lookup } = await setup(t);
  await prepare('first');

  const miss = await lookup();
  assert.equal(miss.status, 'miss');
  assert.ok(miss.cacheDir.startsWith(join(app, '.vispector-visualqa', 'cache')));
  const first = await lookup(['--revision', '1', ...sources]);
  assert.equal(first.status, 'created');
  assert.equal(first.revision, '1');
  await assertScript(first, 'first');
  await assert.rejects(stat(join(cwd, '.vispector-visualqa')), { code: 'ENOENT' });

  // A new spec revision with the same notes keeps the script.
  assert.deepEqual(await lookup(['--revision', '2']), { ...first, status: 'hit' });
  // Whitespace and line endings do not change the notes.
  await prepare('ignored', 'first\r\n\n');
  assert.deepEqual(await lookup(), { ...first, status: 'hit' });
  // A hit ignores new sources unless a refresh is explicit.
  assert.deepEqual(await lookup(sources), { ...first, status: 'hit' });

  await prepare('forced', 'first');
  const forced = await lookup([...sources, '--refresh']);
  assert.equal(forced.status, 'refreshed');
  await assert.rejects(stat(first.actionsModule), { code: 'ENOENT' });
  await assertScript(forced, 'forced');
});

test('stores no notes and removes the script when the spec notes change', async (t) => {
  const { sources, prepare, lookup } = await setup(t);
  await prepare('v1');
  const entry = await lookup(sources);
  assert.equal(entry.status, 'created');
  await assertScript(entry, 'v1');

  const script = await readFile(entry.actionsModule, 'utf8');
  assert.match(script, /^\/\/ vispector-test-notes-sha256: [\da-f]{64}\n/);
  assert.equal((script.match(/vispector-test-notes-sha256/g) ?? []).length, 1);

  await prepare('v2');
  const stale = await lookup();
  assert.deepEqual(stale, { status: 'stale', cacheDir: entry.cacheDir, removed: true });
  await assert.rejects(stat(dirname(entry.actionsModule)), { code: 'ENOENT' });
  await assert.rejects(stat(join(entry.cacheDir, 'current.json')), { code: 'ENOENT' });
  assert.equal((await lookup()).status, 'miss');

  const next = await lookup(sources);
  assert.equal(next.status, 'created');
  assert.deepEqual(await lookup(), { ...next, status: 'hit' });
});

test('publishing over a stale script replaces it in one call', async (t) => {
  const { sources, prepare, lookup } = await setup(t);
  await prepare('v1');
  const entry = await lookup(sources);
  await prepare('v2');
  const next = await lookup(sources);
  assert.equal(next.status, 'refreshed');
  await assert.rejects(stat(entry.actionsModule), { code: 'ENOENT' });
  await assertScript(next, 'v2');
});

test('removes legacy scripts without a notes hash and legacy notes copies', async (t) => {
  const { sources, prepare, lookup } = await setup(t);
  await prepare('v1');
  const entry = await lookup(sources);
  const generation = dirname(entry.actionsModule);
  await writeFile(entry.actionsModule, 'export async function runActions() {}\n');
  await writeFile(join(generation, 'test-notes.md'), 'v1');

  assert.equal((await lookup()).status, 'stale');
  await assert.rejects(stat(generation), { code: 'ENOENT' });
});

test('scopes cache to server, project and full taxonomy context', async (t) => {
  const { sources, prepare, lookup } = await setup(t);
  const variants = [
    { project: 'project-b' },
    { server: 'http://localhost:8081' },
    { context: 'other/team' },
  ];

  await prepare('root');
  const main = await lookup(sources);
  for (const variant of variants) {
    assert.equal((await lookup([], variant)).status, 'miss');
    const entry = await lookup(sources, variant);
    assert.equal(entry.status, 'created');
    assert.notEqual(main.actionsModule, entry.actionsModule);
  }
  assert.deepEqual(await lookup(), { ...main, status: 'hit' });
});

test('rejects a relative data directory and missing notes', async (t) => {
  const { prepare, lookup, cwd, notesFile } = await setup(t);
  await prepare('v1');
  await assert.rejects(lookup([], { dataDir: 'app' }), /absolute path/);
  await writeFile(notesFile, '  \n');
  await assert.rejects(lookup(), /spec test notes/);
  await assert.rejects(stat(join(cwd, '.vispector-visualqa')), { code: 'ENOENT' });
});

test('defaults to <project root>/.vispector-visualqa, honours VISPECTOR_DATA_DIR and removes the legacy cache', async (t) => {
  const { app, prepare, notesFile } = await setup(t);
  await prepare('v1');
  const nested = join(app, 'src');
  await mkdir(join(app, '.git'));
  await mkdir(join(app, '.vispector-ui-check-cache', 'old'), { recursive: true });
  await mkdir(nested);
  const run = async (env = {}) => JSON.parse((await exec(process.execPath, [
    cli, '--project-id', 'p', '--context-path', 'c', '--test-notes', notesFile,
  ], { cwd: nested, env: { ...process.env, VISPECTOR_DATA_DIR: '', ...env } })).stdout);

  const byDefault = await run();
  assert.equal(byDefault.status, 'miss');
  assert.ok(byDefault.cacheDir.startsWith(join(await realpath(app), '.vispector-visualqa', 'cache')));
  await assert.rejects(stat(join(app, '.vispector-ui-check-cache')), { code: 'ENOENT' });

  const custom = join(app, 'custom-data');
  assert.ok((await run({ VISPECTOR_DATA_DIR: custom })).cacheDir.startsWith(join(custom, 'cache')));
  await assert.rejects(run({ VISPECTOR_DATA_DIR: 'relative' }), /VISPECTOR_DATA_DIR must be an absolute path/);
});

test('preserves the current script when publish inputs fail', async (t) => {
  const { sources, prepare, lookup, cwd } = await setup(t);
  await prepare('original');
  const entry = await lookup(sources);
  await rm(join(cwd, 'action.mjs'));
  await assert.rejects(lookup([...sources, '--refresh']), /ENOENT/);
  assert.deepEqual(await lookup(), { ...entry, status: 'hit' });
  await assertScript(entry, 'original');
});

test('publishes complete generations when refreshes run concurrently', async (t) => {
  const { sources, prepare, lookup, cwd } = await setup(t);
  await prepare('first', 'notes');
  await lookup(sources);

  const otherAction = join(cwd, 'other-action.mjs');
  await writeFile(otherAction, 'export async function runActions() { return "other"; }\n');
  const [first, other] = await Promise.all([
    lookup([...sources, '--refresh']),
    lookup(['--target-path', '/start', '--actions-module', otherAction, '--refresh']),
  ]);

  const current = await lookup();
  assert.equal(current.status, 'hit');
  assert.ok([first.actionsModule, other.actionsModule].includes(current.actionsModule));
  await assertScript(current, current.actionsModule === first.actionsModule ? 'first' : 'other');
});
