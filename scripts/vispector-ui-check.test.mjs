import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const exec = promisify(execFile);
const runner = fileURLToPath(new URL('./vispector-ui-check.mjs', import.meta.url));
const cache = fileURLToPath(new URL('./vispector-ui-cache.mjs', import.meta.url));
const contextPath = 'fixture-project/app/panel';
const fixturePage = `<!doctype html>
<style>body { margin: 0 } #panel { height: 900px; background: green; color: white; }</style>
<button onclick="document.querySelector('#panel').hidden = false">Reveal panel</button>
<section hidden id="panel"><h1>Revealed panel</h1></section>`;

test('shared CLI captures the interacted state and preserves artifacts on failure', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'vispector-ui-check-'));
  const checkout = join(root, 'fixture-app');
  await mkdir(checkout);
  t.after(() => rm(root, { recursive: true, force: true }));

  let completion = 'completed';
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/fixture') {
      res.setHeader('content-type', 'text/html');
      res.end(fixturePage);
      return;
    }
    if (req.url !== '/mcp/' || req.headers.authorization !== 'Bearer synthetic-token') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const message = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(message);
    if (message.method === 'notifications/initialized') {
      res.writeHead(202).end();
      return;
    }
    const tool = message.params?.name;
    const value = tool === 'run_inspect'
      ? { inspection_id: 'fixture-inspection', status: 'scheduled' }
      : { inspection_id: 'fixture-inspection', status: completion, data: { result: 'CONTRADICTED' } };
    const result = tool ? { structuredContent: value } : {};
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;

  await Promise.all([
    writeFile(join(checkout, 'notes.md'), 'Click Reveal panel and wait for its heading.\n'),
    writeFile(join(checkout, 'actions.mjs'), `
      export async function runActions({ page }) {
        const heading = page.getByRole('heading', { name: 'Revealed panel' });
        await heading.waitFor({ state: 'hidden' });
        await page.getByRole('button', { name: 'Reveal panel' }).click();
        await heading.waitFor({ state: 'visible' });
      }
    `),
    writeFile(join(checkout, 'invalid.mjs'), 'export const runActions = true;'),
    writeFile(join(checkout, 'failure.mjs'), 'export async function runActions() { throw new Error("actions fixture failure"); }'),
    writeFile(join(checkout, 'signin.mjs'), `export const instructionsSha256 = '${'a'.repeat(64)}';\nexport async function signIn() { throw new Error("sign-in fixture failure"); }`),
  ]);

  async function cacheEntry(extra = [], context = contextPath) {
    const { stdout } = await exec(process.execPath, [
      cache, '--data-dir', join(checkout, '.vispector-visualqa'), '--context-path', context, '--project-id', 'fixture-project-id',
      '--revision', 'fixture-revision', '--server-url', origin, '--test-notes', 'notes.md', ...extra,
    ], { cwd: checkout });
    return JSON.parse(stdout);
  }
  const published = await cacheEntry(['--target-path', '/fixture', '--actions-module', 'actions.mjs']);
  assert.equal(published.status, 'created');

  const output = join(root, 'output');
  function run({ actions = published.actionsModule, notes = 'notes.md', extra = [], timeout = '5000', apiKey = 'synthetic-token' } = {}) {
    return exec(process.execPath, [
      runner, '--app-url', origin, '--target-path', '/fixture', '--context-path', contextPath,
      '--test-notes', notes, '--actions-module', actions, '--output-dir', output, ...extra,
    ], {
      cwd: checkout,
      timeout: 15_000,
      env: {
        ...process.env,
        VISPECTOR_API_KEY: apiKey,
        VISPECTOR_API_URL: origin,
        VISPECTOR_POLL_INTERVAL_MS: '100',
        VISPECTOR_INSPECTION_TIMEOUT_MS: timeout,
      },
    });
  }

  async function screenshot() {
    const pngFiles = (await readdir(output, { recursive: true })).filter((name) => name.endsWith('.png'));
    assert.equal(pngFiles.length, 1);
    return readFile(join(output, pngFiles[0]));
  }

  const { stdout } = await run();
  assert.match(stdout, /fixture-inspection/);
  assert.match(stdout, /CONTRADICTED/);
  const notesPath = /^Test notes saved: (.+)$/m.exec(stdout)?.[1];
  assert.ok(notesPath);
  assert.equal(await readFile(notesPath, 'utf8'), 'Click Reveal panel and wait for its heading.\n');
  const submission = calls.find(({ params }) => params?.name === 'run_inspect');
  assert.equal(submission.params.arguments.input.taxonomy_path, contextPath);
  const image = await screenshot();
  assert.deepEqual(image, Buffer.from(submission.params.arguments.input.image.data_base64, 'base64'));
  assert.ok(image.readUInt32BE(20) >= 900, 'full-page PNG includes height revealed by the action');

  calls.length = 0;
  await rm(output, { recursive: true, force: true });
  const capture = await run({ extra: ['--capture-only'], apiKey: '' });
  assert.match(capture.stdout, /Screenshot saved:/);
  assert.doesNotMatch(capture.stdout, /Inspection accepted:/);
  assert.ok((await screenshot()).readUInt32BE(20) >= 900);
  assert.equal(calls.length, 0, 'capture-only never contacts MCP');
  for (const actions of ['missing.mjs', 'invalid.mjs']) {
    await assert.rejects(run({ actions }), { stderr: /setup/i });
  }
  // Only the published script runs, and only with the notes it was compiled from.
  await assert.rejects(run({ actions: 'actions.mjs' }), { stderr: /not published by vispector-ui-cache/ });
  await writeFile(join(checkout, 'other-notes.md'), 'Different steps.\n');
  await assert.rejects(run({ notes: 'other-notes.md' }), { stderr: /different test notes/ });
  assert.equal(calls.length, 0, 'rejected scripts never contact MCP');
  await assert.rejects(run({ extra: ['--signin-module', 'signin.mjs', '--signin-sha256', 'b'.repeat(64)] }), { stderr: /other sign-in instructions/ });
  await assert.rejects(run({ extra: ['--signin-module', 'signin.mjs', '--signin-sha256', 'a'.repeat(64)] }), { stderr: /during sign-in: sign-in fixture failure/i });

  // --signin-only runs just the sign-in against the app and captures where it ends.
  const signinOnly = (module, hash = 'a'.repeat(64)) => exec(process.execPath, [
    runner, '--signin-only', '--app-url', origin, '--target-path', '/fixture',
    '--signin-module', module, '--signin-sha256', hash, '--output-dir', output,
  ], { cwd: checkout, timeout: 15_000, env: { ...process.env, VISPECTOR_API_KEY: '' } });
  await writeFile(join(checkout, 'ok-signin.mjs'), `export const instructionsSha256 = '${'a'.repeat(64)}';
export async function signIn({ page, targetUrl }) { await page.goto(String(targetUrl)); }`);
  calls.length = 0;
  const signedIn = await signinOnly('ok-signin.mjs');
  assert.match(signedIn.stdout, /^Sign-in confirmed: .+\/fixture$/m);
  const shot = /^Screenshot saved: (.+signin\.png)$/m.exec(signedIn.stdout)?.[1];
  assert.ok(shot && (await readFile(shot)).length > 0);
  assert.equal(calls.length, 0, 'signin-only never contacts MCP');
  await assert.rejects(signinOnly('signin.mjs'), { stderr: /during sign-in: sign-in fixture failure/i });
  await assert.rejects(signinOnly('ok-signin.mjs', 'b'.repeat(64)), { stderr: /other sign-in instructions/ });
  await rm(output, { recursive: true, force: true });
  const failureContext = 'fixture-project/app/failure';
  const cached = await cacheEntry(['--target-path', '/fixture', '--actions-module', 'failure.mjs'], failureContext);
  assert.equal(cached.status, 'created');
  await assert.rejects(
    run({ actions: cached.actionsModule }),
    { stderr: /during actions: actions fixture failure/i },
  );
  assert.deepEqual(await cacheEntry([], failureContext), { ...cached, status: 'hit' });
  assert.equal(calls.length, 0, 'setup, sign-in and actions failures never contact MCP');

  await rm(output, { recursive: true, force: true });
  completion = 'failed';
  await assert.rejects(run(), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /fixture-inspection/);
    assert.match(error.stdout, /"status"\s*:\s*"failed"/);
    return true;
  });
  assert.ok((await screenshot()).readUInt32BE(20) >= 900);

  await rm(output, { recursive: true, force: true });
  completion = 'running';
  await assert.rejects(run({ timeout: '400' }), { stderr: /timed out/i });
  assert.ok((await screenshot()).readUInt32BE(20) >= 900);
});
