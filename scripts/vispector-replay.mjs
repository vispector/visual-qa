#!/usr/bin/env node

// vispector-replay <job.json>
//
// The one command an agent runs for UI replay. The local MCP tool
// vis_prepare_replay writes the job (notes, instructions and hashes read from
// Vispector) and returns the full command. The agent runs the same command
// again after each step; the output starts with one of:
//
//   NEXT: write_file   write FILE, then run the same command again
//   NEXT: ask_user     say MESSAGE to the user and wait
//   NEXT: inspect      call vis_upload_image with the printed arguments
//   NEXT: done         report the result
//   NEXT: stop         report MESSAGE
//
// Drafts go to <data dir>/work. A draft is moved away as soon as it is used,
// so each file is written new. Each kind of file may be repaired once per job.

import { execFile, spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from './vispector-data-dir.mjs';

const script = (name) => fileURLToPath(new URL(`./${name}.mjs`, import.meta.url));
const FILES = { setup: 'setup.json', signin: 'signin-steps.js', actions: 'actions.mjs' };
const MAX_FAILURES = 2;
const AGAIN = 'THEN: run the same command again.';

const GUIDES = {
  setup: (job) => `Write the app URL from TEST SETUP as JSON. Add startCommand and services only
if TEST SETUP names them. services lists other HTTP URLs that must answer.

EXAMPLE:
{ "appUrl": "http://localhost:5173", "startCommand": "npm run dev", "services": ["http://localhost:8080/health"] }

TEST SETUP:
${job.testSetup}`,
  signin: (job) => `Write two functions and nothing else. No import, export or require.
- signedIn(): returns true when the success check in TEST SIGN-IN holds.
- steps(): one line per TEST SIGN-IN step, in order, with the exact button and link text.
Available: open(path), click(text), fill(label, value), visible(locator),
getJson(path) -> { ok, status, body }, page. Read secrets only from process.env.

EXAMPLE:
async function signedIn() {
  const { ok, body } = await getJson('/auth/session');
  return ok && body.authenticated === true;
}
async function steps() {
  await click('Sign in');
  await fill('Password', process.env.APP_TEST_PASSWORD);
  await click('Continue');
}

TEST SIGN-IN:
${job.testSignin}`,
  actions: (job) => `Write a script that does every step in TEST NOTES, in order.
- targetPath is the route where the notes start. It is already open when runActions starts.
- The last line waits for something visible in the final state.
- No import lines. No fixed sleeps.

EXAMPLE:
export const targetPath = '/settings';
export async function runActions({ page }) {
  await page.getByRole('button', { name: 'Open billing' }).click();
  await page.getByRole('heading', { name: 'Billing' }).waitFor({ state: 'visible' });
}

TEST NOTES:
${job.testNotes}`,
};

const readOptional = (path) => readFile(path, 'utf8').catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const clean = (text) => String(text).replace(/\x1b\[[\d;]*m/g, '').trim().slice(0, 1500);

// The outcome to print. Thrown from any depth to end the run.
class Next extends Error {
  constructor(kind, lines, exitCode = 0) {
    super(kind);
    this.text = [`NEXT: ${kind}`, ...lines].join('\n');
    this.exitCode = exitCode;
  }
}
const stop = (message) => new Next('stop', [`MESSAGE: ${message}`], 1);

const call = (name, args) => new Promise((done) => {
  execFile(process.execPath, [script(name), ...args], { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) =>
    done({ ok: !error, stdout, stderr }));
});

async function readJob(path) {
  if (!path) throw stop('Missing job file. Call vis_prepare_replay and run the command it returns.');
  const text = await readOptional(resolve(path));
  if (text === null) throw stop('The job file no longer exists. Call vis_prepare_replay again.');
  return JSON.parse(text);
}

// Work files belong to one job; a new job starts clean.
async function openWork(dataDir, job) {
  const dir = join(dataDir, 'work');
  const statePath = join(dir, 'state.json');
  let state = JSON.parse(await readOptional(statePath) ?? 'null');
  if (state?.jobId !== job.id) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true, mode: 0o700 });
    state = { jobId: job.id, failures: {} };
  }
  const save = () => writeFile(statePath, JSON.stringify(state) + '\n', { mode: 0o600 });
  await save();

  const path = (kind) => join(dir, FILES[kind]);
  const used = (kind) => join(dir, `used-${FILES[kind]}`);
  const ask = (kind, extra = []) => new Next('write_file', [`FILE: ${path(kind)}`, ...extra, AGAIN, '', GUIDES[kind](job)]);
  return {
    dir,
    ask,
    // Takes the draft if the agent wrote one: returns its used path and text.
    async take(kind) {
      const text = await readOptional(path(kind));
      if (text === null) return null;
      await rename(path(kind), used(kind));
      return { path: used(kind), text };
    },
    // Asks for a corrected file once, then stops.
    async failed(kind, error, current) {
      state.failures[kind] = (state.failures[kind] ?? 0) + 1;
      await save();
      if (state.failures[kind] >= MAX_FAILURES) {
        return stop(`${FILES[kind]} failed ${MAX_FAILURES} times. Last error: ${clean(error)}`);
      }
      const previous = current ?? await readOptional(used(kind));
      return ask(kind, [
        `ERROR: ${clean(error)}`,
        ...(previous ? ['Write the whole file again with this error fixed. Previous file:', previous.trim(), ''] : []),
      ]);
    },
  };
}

const httpUrl = (value) => {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error(`${value} must be an HTTP(S) URL without credentials.`);
  return url.href;
};
const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

// setup.json -> vispector-ui-env arguments. The preflight is generated here:
// the app may answer with any status, the other services must succeed.
async function setupArgs(work, draft) {
  const { appUrl, startCommand, services = [] } = JSON.parse(draft.text);
  if (typeof appUrl !== 'string') throw new Error('appUrl is required.');
  if (startCommand != null && typeof startCommand !== 'string') throw new Error('startCommand must be text.');
  if (!Array.isArray(services)) throw new Error('services must be a list of URLs.');
  const args = ['--app-url', httpUrl(appUrl)];
  if (startCommand?.trim()) args.push('--start-command', startCommand);
  if (services.length) {
    const preflight = join(work.dir, 'preflight.sh');
    const check = (flags, url) => `curl ${flags} -o /dev/null --max-time 5 ${quote(url)} || { echo ${quote(`Not reachable: ${url}`)}; exit 1; }`;
    await writeFile(preflight, [check('-sS', httpUrl(appUrl)), ...services.map((url) => check('-fsS', httpUrl(url)))].join('\n') + '\n');
    args.push('--preflight', preflight);
  }
  return args;
}

async function prepareEnvironment(job, work) {
  const args = ['--setup-sha256', job.testSetupSha256, '--signin-sha256', job.testSigninSha256 ?? ''];
  const setup = await work.take('setup');
  if (setup) {
    try { args.push(...await setupArgs(work, setup)); } catch (error) { throw await work.failed('setup', error.message); }
  }
  const signin = job.testSigninSha256 ? await work.take('signin') : null;
  if (signin) args.push('--signin-steps', signin.path);

  const { stdout, stderr } = await call('vispector-ui-env', args);
  let env;
  try { env = JSON.parse(stdout); } catch { throw stop(`Environment check failed: ${clean(stderr || stdout)}`); }
  if (env.status === 'error') {
    if (signin && env.message.includes('--signin-steps')) throw await work.failed('signin', env.message.replaceAll('--signin-steps', FILES.signin));
    if (setup) throw await work.failed('setup', env.message);
    throw stop(env.message);
  }
  if (env.status === 'compile') throw work.ask(env.compile[0]);
  if (env.status === 'not-ready') {
    throw new Next('ask_user', [
      `MESSAGE: The app is not ready at ${env.appUrl}. ${clean(env.output)}`,
      env.startCommand ? `Please start it with: ${env.startCommand}` : 'Please start the app.',
      'Do not start it yourself. When the user says it is running, run the same command again.',
    ], 1);
  }
  return env;
}

function checkActions(draft) {
  const targetPath = /^export const targetPath = (['"])(\/[^'"\n]*)\1;?\s*$/m.exec(draft.text)?.[2];
  if (!targetPath) throw new Error("The file must contain: export const targetPath = '/route';");
  if (!/^export async function runActions\s*\(/m.test(draft.text)) throw new Error('The file must contain: export async function runActions({ page }) { ... }');
  if (/^\s*import\b/m.test(draft.text) || /\brequire\s*\(|\bimport\s*\(/.test(draft.text)) throw new Error('The file must not import anything.');
  const check = spawnSync(process.execPath, ['--check', draft.path], { encoding: 'utf8' });
  if (check.status !== 0) throw new Error(check.stderr.split('\n').find((line) => /Error/.test(line)) ?? 'The file is not valid JavaScript.');
  return targetPath;
}

async function prepareActions(job, work, env) {
  const notes = join(work.dir, 'test-notes.md');
  await writeFile(notes, job.testNotes, { mode: 0o600 });
  const args = [
    '--data-dir', env.dataDir, '--project-id', job.projectId, '--context-path', job.contextPath,
    '--test-notes', notes, '--server-url', job.serverUrl,
    ...(job.workspaceVersion ? ['--revision', job.workspaceVersion] : []),
  ];
  const draft = await work.take('actions');
  if (draft) {
    let targetPath;
    try { targetPath = checkActions(draft); } catch (error) { throw await work.failed('actions', error.message); }
    args.push('--target-path', targetPath, '--actions-module', draft.path, '--refresh');
  }
  const { ok, stdout, stderr } = await call('vispector-ui-cache', args);
  if (!ok) throw stop(clean(stderr));
  const cache = JSON.parse(stdout);
  if (!cache.actionsModule) throw work.ask('actions');
  return { ...cache, notes };
}

async function check(work, args, currentActions) {
  const { ok, stdout, stderr } = await call('vispector-ui-check', args);
  if (ok) {
    return {
      screenshot: /^Screenshot saved: (.+)$/m.exec(stdout)[1],
      signedInAt: /^Sign-in confirmed: (.+)$/m.exec(stdout)?.[1],
    };
  }
  const [, stage, message] = /UI check failed during ([\w-]+): ([\s\S]*)/.exec(stderr) ?? [null, 'setup', stderr || 'unknown error'];
  if (message.includes('CHROMIUM_NOT_INSTALLED')) {
    throw new Next('ask_user', [
      'MESSAGE: May I install Chromium for Vispector replay?',
      `If yes, run: node ${quote(script('vispector-ui-check'))} --install-browser`,
      'Then run the same command again. If no, stop.',
    ], 1);
  }
  if (stage === 'sign-in') throw await work.failed('signin', message);
  if (stage === 'actions') throw await work.failed('actions', message, currentActions);
  throw stop(`Replay failed during ${stage}: ${clean(message)}`);
}

async function show(job) {
  const { stdout, stderr } = await call('vispector-ui-env', [
    '--status', '--setup-sha256', job.testSetupSha256 ?? '', '--signin-sha256', job.testSigninSha256 ?? '',
  ]);
  const status = JSON.parse(stdout || '{}');
  if (status.status !== 'status') throw stop(status.message ?? clean(stderr));
  const meaning = {
    current: 'built and up to date', stale: 'outdated, rebuilt on next use', missing: 'not built yet', none: 'no instructions in Vispector',
  };
  return new Next('done', [
    `SETUP: ${meaning[status.setup]}`, `SIGN-IN: ${meaning[status.signin]}`,
    ...(status.appUrl ? [`APP URL: ${status.appUrl}`] : []),
    ...(status.startCommand ? [`START COMMAND: ${status.startCommand}`] : []),
    `DATA FOLDER: ${status.dataDir}`, '',
    'TEST SETUP:', job.testSetup ?? 'none', '', 'TEST SIGN-IN:', job.testSignin ?? 'none',
  ]);
}

async function run() {
  const job = await readJob(process.argv[2]);
  if (job.mode === 'show') return show(job);
  const { dataDir } = await resolveDataDir();
  const work = await openWork(dataDir, job);
  const env = await prepareEnvironment(job, work);
  const signin = env.signinModule ? ['--signin-module', env.signinModule, '--signin-sha256', job.testSigninSha256] : [];

  if (job.mode === 'signin') {
    const result = await check(work, ['--signin-only', '--app-url', env.appUrl, ...signin]);
    return new Next('done', [
      `MESSAGE: Sign-in works. Signed in at ${result.signedInAt}`,
      `SCREENSHOT: ${result.screenshot}`, `SIGN-IN SCRIPT: ${env.signinModule}`,
    ]);
  }

  const cache = await prepareActions(job, work, env);
  const result = await check(work, [
    '--capture-only', '--app-url', env.appUrl, '--target-path', cache.targetPath,
    '--context-path', job.contextPath, '--test-notes', cache.notes, '--actions-module', cache.actionsModule, ...signin,
  ], await readOptional(cache.actionsModule).then((text) =>
    // Shown only if the script fails: the file form the agent writes.
    text.replace(/^\/\/ vispector-test-notes-sha256:.*\n/, '')));
  return new Next('inspect', [
    'CALL: vis_upload_image',
    `ARGUMENTS: ${JSON.stringify({ path: result.screenshot, mode: 'inspect', taxonomy_path: job.taxonomyPath })}`,
    'Call it once.',
    `SCREENSHOT: ${result.screenshot}`,
    `SCRIPT: ${cache.status === 'hit' ? 'reused' : 'new'} ${cache.actionsModule}`,
  ]);
}

let outcome;
try {
  outcome = await run();
} catch (error) {
  outcome = error instanceof Next ? error : stop(error.message);
}
console.log(outcome.text);
process.exitCode = outcome.exitCode;
