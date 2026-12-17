import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { handleMessage } from '../runtime/local-server.mjs';

const SIGNIN = `async function signedIn() {
  const { ok, body } = await getJson('/auth/session');
  return ok && body.authenticated === true;
}
async function steps() { await click('Sign in'); }`;
const ACTIONS = `export const targetPath = '/settings';
export async function runActions({ page }) {
  await page.getByRole('button', { name: 'Open billing' }).click();
  await page.getByRole('heading', { name: 'Billing' }).waitFor({ state: 'visible' });
}`;
const NOTES = 'Open Settings.\nClick "Open billing"   \n\n- wait for Billing ✓';

// Plays the agent: asks the local MCP for the command, then runs exactly that.
async function setup(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'vispector-replay-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  await mkdir(join(app, '.git'), { recursive: true });
  const server = createServer((req, res) => {
    const signedIn = /session=1/.test(req.headers.cookie ?? '');
    if (req.url === '/down') return res.writeHead(503).end();
    if (req.url === '/auth/session') return res.setHeader('content-type', 'application/json').end(JSON.stringify({ authenticated: signedIn }));
    if (req.url === '/login') return res.writeHead(302, { 'set-cookie': 'session=1; Path=/', location: '/' }).end();
    res.setHeader('content-type', 'text/html');
    return res.end(signedIn
      ? `<button onclick="document.body.innerHTML='<h1>Billing</h1>'">Open billing</button>`
      : '<a href="/login">Sign in</a>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));

  const project = {
    project_id: 'p1', test_setup: 'App runs locally.', test_setup_sha256: '1'.repeat(64),
    test_signin: 'Click Sign in.', test_signin_sha256: 'a'.repeat(64),
  };
  const specs = [{ taxonomy_path: 'app/settings', test_notes: NOTES }];
  const client = {
    url: 'https://vispector.example/mcp/',
    async connect() {},
    async callTool(name, args) {
      if (name === 'list_projects') return { items: [{ project_id: 'p1', slug: 'sample' }] };
      if (name === 'get_project') return project;
      const scope = args.subtree.taxonomy_path;
      return { workspace_version: 'ws-1', items: specs.filter((item) => item.taxonomy_path === scope || item.taxonomy_path.startsWith(`${scope}/`)) };
    },
  };
  const tool = async (name, args = {}) => {
    const { result } = await handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, client);
    return result.isError ? JSON.parse(result.content[0].text) : result.structuredContent;
  };
  await tool('vis_set_context', { context: 'sample/app/settings' });
  const run = (command) => new Promise((done) => {
    exec(command, { cwd: app }, (error, stdout) => done({
      code: error?.code ?? 0, text: stdout,
      next: /^NEXT: (\w+)$/m.exec(stdout)?.[1], file: /^FILE: (.+)$/m.exec(stdout)?.[1],
    }));
  });
  const appUrl = `http://127.0.0.1:${server.address().port}`;
  return { app, appUrl, project, specs, tool, run, work: join(app, '.vispector-visualqa', 'work') };
}
const jobPath = (command) => /(\S+job\.json)$/.exec(command)[1];

test('one repeated command leads from nothing to a screenshot, then reuses the scripts', async (t) => {
  const { app, appUrl, tool, run, work } = await setup(t);
  const { command, taxonomy_path: path } = await tool('vis_prepare_replay');
  assert.equal(path, 'app/settings');
  assert.equal((await stat(jobPath(command))).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(jobPath(command), 'utf8')).testNotes, NOTES);

  let out = await run(command);
  assert.equal(out.next, 'write_file');
  assert.equal(out.file, join(work, 'setup.json'));
  assert.match(out.text, /TEST SETUP:\nApp runs locally\./);
  assert.equal(await readFile(join(app, '.vispector-visualqa', '.gitignore'), 'utf8'), '*\n');
  await writeFile(out.file, JSON.stringify({ appUrl, startCommand: 'npm run dev', services: [`${appUrl}/auth/session`] }));

  out = await run(command);
  assert.equal(out.file, join(work, 'signin-steps.js'));
  await writeFile(out.file, SIGNIN);

  out = await run(command);
  assert.equal(out.file, join(work, 'actions.mjs'));
  assert.ok(out.text.includes(`TEST NOTES:\n${NOTES}`));
  await writeFile(out.file, ACTIONS);

  out = await run(command);
  assert.equal(out.next, 'inspect', out.text);
  assert.equal(out.code, 0);
  const args = JSON.parse(/^ARGUMENTS: (.+)$/m.exec(out.text)[1]);
  t.after(() => rm(dirname(args.path), { recursive: true, force: true }));
  assert.deepEqual({ ...args, path: null }, { path: null, mode: 'inspect', taxonomy_path: 'app/settings' });
  await access(args.path);
  assert.match(out.text, /^SCRIPT: new /m);

  // A later request needs no files.
  out = await run((await tool('vis_prepare_replay')).command);
  assert.equal(out.next, 'inspect', out.text);
  assert.match(out.text, /^SCRIPT: reused /m);
  t.after(() => rm(dirname(/^SCREENSHOT: (.+)$/m.exec(out.text)[1]), { recursive: true, force: true }));
});

test('a failing script is repaired once, then the run stops', async (t) => {
  const { appUrl, project, tool, run } = await setup(t);
  project.test_signin = null;
  project.test_signin_sha256 = null;
  const { command } = await tool('vis_prepare_replay');
  await writeFile((await run(command)).file, JSON.stringify({ appUrl }));
  const { file } = await run(command);

  await writeFile(file, "export const targetPath = '/';\nexport async function runActions() { throw new Error('no such button'); }");
  let out = await run(command);
  assert.equal(out.next, 'write_file');
  assert.equal(out.file, file);
  assert.match(out.text, /^ERROR: no such button$/m);
  assert.match(out.text, /Previous file:\nexport const targetPath/);
  assert.doesNotMatch(out.text, /vispector-test-notes-sha256/);
  await assert.rejects(access(file), 'the used draft is gone, so the agent writes a new file');

  await writeFile(file, "import fs from 'node:fs';\nexport const targetPath = '/';\nexport async function runActions() {}");
  out = await run(command);
  assert.equal(out.next, 'stop');
  assert.equal(out.code, 1);
  assert.match(out.text, /failed 2 times.*must not import/);

  // A new request may repair the script that is still cached.
  const again = (await tool('vis_prepare_replay')).command;
  out = await run(again);
  assert.equal(out.next, 'write_file');
  await writeFile(out.file, "export const targetPath = '/';\nexport async function runActions({ page }) { await page.getByText('Sign in').waitFor(); }");
  out = await run(again);
  assert.equal(out.next, 'inspect', out.text);
  t.after(() => rm(dirname(/^SCREENSHOT: (.+)$/m.exec(out.text)[1]), { recursive: true, force: true }));
});

test('sign-in mode repairs a broken script and confirms it against the app', async (t) => {
  const { appUrl, tool, run } = await setup(t);
  const { command } = await tool('vis_prepare_replay', { mode: 'signin', project: 'sample' });
  await writeFile((await run(command)).file, JSON.stringify({ appUrl }));
  let out = await run(command);
  await writeFile(out.file, SIGNIN.replace("await click('Sign in')", "throw new Error('wrong link')"));
  out = await run(command);
  assert.equal(out.next, 'write_file');
  assert.match(out.text, /^ERROR: wrong link$/m);
  await writeFile(out.file, SIGNIN);
  out = await run(command);
  assert.equal(out.next, 'done', out.text);
  assert.match(out.text, /Signed in at http/);
  t.after(() => rm(dirname(/^SCREENSHOT: (.+)$/m.exec(out.text)[1]), { recursive: true, force: true }));
});

test('asks the user to start an app or service that does not answer', async (t) => {
  const { appUrl, tool, run } = await setup(t);
  const { command } = await tool('vis_prepare_replay');
  let { file } = await run(command);
  await writeFile(file, '{ not json');
  let out = await run(command);
  assert.equal(out.next, 'write_file');
  await writeFile(file, JSON.stringify({ appUrl, startCommand: 'npm run dev', services: [`${appUrl}/down`] }));
  ({ file } = await run(command));
  await writeFile(file, SIGNIN);
  out = await run(command);
  assert.equal(out.next, 'ask_user');
  assert.match(out.text, /Not reachable: http.*\/down/);
  assert.match(out.text, /start it with: npm run dev/);
});

test('show reports the setup without creating files', async (t) => {
  const { app, tool, run } = await setup(t);
  const out = await run((await tool('vis_prepare_replay', { mode: 'show', project: 'sample' })).command);
  assert.equal(out.next, 'done');
  assert.match(out.text, /^SETUP: not built yet$/m);
  assert.match(out.text, /TEST SIGN-IN:\nClick Sign in\./);
  await assert.rejects(access(join(app, '.vispector-visualqa')));
});

test('vis_prepare_replay reports what is missing', async (t) => {
  const { project, specs, tool, run } = await setup(t);
  specs.push({ taxonomy_path: 'app/home', test_notes: 'Open home.' });
  const choose = await tool('vis_prepare_replay', { taxonomy_path: 'app' });
  assert.equal(choose.code, 'CHOOSE_SPEC');
  assert.match(choose.message, /app\/settings, app\/home/);
  assert.equal((await tool('vis_prepare_replay', { taxonomy_path: 'app/other' })).code, 'NO_TEST_NOTES');
  assert.equal((await tool('vis_prepare_replay', { project: 'sample' })).code, 'INVALID_CONTEXT');
  project.test_signin_sha256 = null;
  assert.equal((await tool('vis_prepare_replay', { mode: 'signin', project: 'sample' })).code, 'NO_TEST_SIGNIN');
  project.test_setup_sha256 = null;
  assert.equal((await tool('vis_prepare_replay')).code, 'NO_TEST_SETUP');

  const gone = await run(`node ${new URL('./vispector-replay.mjs', import.meta.url).pathname} /no/such/job.json`);
  assert.equal(gone.next, 'stop');
  assert.match(gone.text, /Call vis_prepare_replay again/);
});
