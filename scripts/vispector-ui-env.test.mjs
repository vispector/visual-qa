import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('./vispector-ui-env.mjs', import.meta.url));

async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'vispector-env-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const nested = join(app, 'src', 'pages');
  const work = join(root, 'work');
  await mkdir(nested, { recursive: true });
  await mkdir(work);
  await mkdir(join(app, '.git'));

  const server = createServer((req, res) => res.writeHead(req.url === '/down' ? 503 : 200).end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  const appUrl = `http://127.0.0.1:${server.address().port}`;

  const file = async (name, text) => { await writeFile(join(work, name), text); return join(work, name); };
  const run = (cwd, args) => new Promise((done) => {
    execFile(process.execPath, [cli, ...args], { cwd }, (error, stdout) => {
      done({ code: error?.code ?? 0, result: JSON.parse(stdout) });
    });
  });
  return { app, nested, env: join(app, '.vispector-visualqa'), appUrl, file, run };
}

const H = (c) => c.repeat(64);
const STEPS = `async function signedIn() {
  const { ok, body } = await getJson('/auth/session');
  return ok && body.authenticated === true;
}
async function steps() {
  await click('Sign in');
}`;

test('builds setup files from the Vispector hash and reuses them while it matches', async (t) => {
  const { app, nested, env, appUrl, file, run } = await setup(t);

  const first = await run(nested, ['--setup-sha256', H('1')]);
  assert.equal(first.code, 3);
  assert.deepEqual(first.result, { status: 'compile', dataDir: env, compile: ['setup'] });
  assert.equal(await readFile(join(env, '.gitignore'), 'utf8'), '*\n');

  const preflight = await file('preflight.sh', '#!/usr/bin/env bash\ntest "$APP_URL" = "' + appUrl + '" && echo preflight-ok\n');
  const ready = await run(nested, [
    '--setup-sha256', H('1'), '--app-url', `${appUrl}/`, '--start-command', 'npm run dev', '--preflight', preflight,
  ]);
  assert.equal(ready.code, 0);
  assert.deepEqual(ready.result, {
    status: 'ready', dataDir: env, projectRoot: app, appUrl, signinModule: null, startCommand: 'npm run dev',
    cacheDir: join(env, 'cache'), output: 'preflight-ok',
  });
  assert.match(await readFile(join(env, 'preflight.sh'), 'utf8'), new RegExp(`^# vispector-test-setup-sha256: ${H('1')}\ntest `));
  assert.equal((await run(app, ['--setup-sha256', H('1')])).result.status, 'ready');

  // Another hash: the files are removed.
  assert.deepEqual((await run(app, ['--setup-sha256', H('2')])).result.compile, ['setup']);
  await assert.rejects(stat(join(env, 'config.json')), { code: 'ENOENT' });
  await assert.rejects(stat(join(env, 'preflight.sh')), { code: 'ENOENT' });

  // Without a preflight the app URL is probed; an HTTP status means it is up.
  const probed = await run(app, ['--setup-sha256', H('2'), '--app-url', `${appUrl}/down`]);
  assert.equal(probed.result.status, 'ready');
  assert.match(probed.result.output, /HTTP 503/);
});

test('builds signin.mjs from the template and the navigation block', async (t) => {
  const { app, env, appUrl, file, run } = await setup(t);
  await run(app, ['--setup-sha256', H('1'), '--app-url', appUrl]);

  assert.deepEqual((await run(app, ['--setup-sha256', H('1'), '--signin-sha256', H('a')])).result.compile, ['signin']);
  const steps = await file('steps.js', STEPS);
  const ready = await run(app, ['--setup-sha256', H('1'), '--signin-sha256', H('a'), '--signin-steps', steps]);
  assert.equal(ready.result.status, 'ready');
  assert.equal(ready.result.signinModule, join(env, 'signin.mjs'));
  const module = await readFile(join(env, 'signin.mjs'), 'utf8');
  assert.match(module, new RegExp(`^export const instructionsSha256 = '${H('a')}';$`, 'm'));
  assert.match(module, /\n  async function steps\(\) \{\n    await click\('Sign in'\);/);
  assert.equal((await import(join(env, 'signin.mjs'))).instructionsSha256, H('a'));

  // New instructions in Vispector: the old script is dropped.
  assert.deepEqual((await run(app, ['--setup-sha256', H('1'), '--signin-sha256', H('b')])).result.compile, ['signin']);
  await assert.rejects(stat(join(env, 'signin.mjs')), { code: 'ENOENT' });

  await run(app, ['--setup-sha256', H('1'), '--signin-sha256', H('b'), '--signin-steps', steps]);
  const cleared = await run(app, ['--setup-sha256', H('1')]);
  assert.equal(cleared.result.signinModule, null);
  await assert.rejects(stat(join(env, 'signin.mjs')), { code: 'ENOENT' });
});

test('rejects navigation blocks that are not plain navigation', async (t) => {
  const { app, env, file, run } = await setup(t);
  const publish = async (text) =>
    (await run(app, ['--signin-only', '--signin-sha256', H('a'), '--signin-steps', await file('steps.js', text)])).result;

  assert.match((await publish(`import fs from 'node:fs';\n${STEPS}`)).message, /no import, export or require/);
  assert.match((await publish('async function steps() {}')).message, /async function signedIn/);
  assert.match((await publish(`${STEPS}\nasync function broken( {`)).message, /not valid JavaScript/);
  await assert.rejects(stat(join(env, 'signin.mjs')), { code: 'ENOENT' });
  await assert.rejects(stat(join(env, 'signin.draft.mjs')), { code: 'ENOENT' });
  assert.match((await run(app, ['--signin-only', '--signin-sha256', 'abc'])).result.message, /64-character hash/);
});

test('reports a failing preflight and rejects bad inputs', async (t) => {
  const { app, appUrl, file, run } = await setup(t);
  const failing = await file('preflight.sh', 'echo "backend /health refused" >&2; exit 1\n');
  const down = await run(app, ['--setup-sha256', H('1'), '--app-url', appUrl, '--preflight', failing]);
  assert.equal(down.code, 1);
  assert.equal(down.result.status, 'not-ready');
  assert.match(down.result.output, /backend \/health refused/);

  assert.match((await run(app, [])).result.message, /no setup instructions/);
  assert.match((await run(app, ['--setup-sha256', ''])).result.message, /no setup instructions/);
  assert.match((await run(app, ['--setup-sha256', H('2'), '--app-url', 'http://u:p@localhost'])).result.message, /without credentials/);
});

test('--signin-only checks and builds only signin.mjs', async (t) => {
  const { app, env, file, run } = await setup(t);

  const missing = await run(app, ['--signin-only', '--signin-sha256', H('a')]);
  assert.equal(missing.code, 3);
  assert.deepEqual(missing.result, { status: 'compile', dataDir: env, compile: ['signin'] });

  const steps = await file('steps.js', STEPS);
  const ready = await run(app, ['--signin-only', '--signin-sha256', H('a'), '--signin-steps', steps]);
  assert.deepEqual(ready.result, { status: 'ready', dataDir: env, signinModule: join(env, 'signin.mjs') });
  await assert.rejects(stat(join(env, 'config.json')), { code: 'ENOENT' });
  assert.equal((await run(app, ['--signin-only', '--signin-sha256', H('a')])).result.status, 'ready');
  assert.deepEqual((await run(app, ['--signin-only', '--signin-sha256', H('b')])).result.compile, ['signin']);

  const none = await run(app, ['--signin-only', '--signin-sha256', 'null']);
  assert.deepEqual(none.result, { status: 'none', dataDir: env, signinModule: null });
});

test('--status reports the local files and changes nothing', async (t) => {
  const { app, env, appUrl, file, run } = await setup(t);
  const status = (args) => run(app, ['--status', ...args]);

  const empty = await status(['--setup-sha256', H('1'), '--signin-sha256', H('a')]);
  assert.equal(empty.code, 0);
  assert.equal(empty.result.setup, 'missing');
  assert.equal(empty.result.signin, 'missing');

  await run(app, ['--setup-sha256', H('1'), '--app-url', appUrl, '--start-command', 'npm run dev']);
  await run(app, ['--signin-only', '--signin-sha256', H('a'), '--signin-steps', await file('steps.js', STEPS)]);
  const current = await status(['--setup-sha256', H('1'), '--signin-sha256', H('a')]);
  assert.deepEqual(current.result, {
    status: 'status', dataDir: env, projectRoot: app, setup: 'current', appUrl, startCommand: 'npm run dev',
    preflight: null, signin: 'current', signinModule: join(env, 'signin.mjs'), cacheDir: join(env, 'cache'),
  });

  const stale = await status(['--setup-sha256', H('1'), '--signin-sha256', H('b')]);
  assert.equal(stale.result.signin, 'stale');
  assert.equal((await stat(join(env, 'signin.mjs'))).isFile(), true);
  assert.equal((await status(['--setup-sha256', H('1')])).result.signin, 'none');
});
