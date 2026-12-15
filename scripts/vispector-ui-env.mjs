#!/usr/bin/env node

// Keeps the data folder ($VISPECTOR_DATA_DIR or <project root>/.vispector-visualqa,
// see vispector-data-dir.mjs) in step with the project's test_setup and
// test_signin. Vispector stores a SHA-256 of each text when it is saved
// (test_setup_sha256, test_signin_sha256; null = no instructions). Each local
// file carries the hash it was built from; a file with another hash is deleted.
//
//   config.json   {"testSetupSha256", "appUrl", "startCommand"}   from test_setup
//   preflight.sh  optional, first line "# vispector-test-setup-sha256: <hash>"
//   signin.mjs    vispector-signin-template.mjs with the agent's navigation
//                 block and `export const instructionsSha256 = '<hash>'`
//   cache/        replay scripts written by vispector-ui-cache
//
// Lookup:  --setup-sha256 HASH [--signin-sha256 HASH]
// Publish: add --app-url URL [--start-command CMD] [--preflight FILE] for setup,
//          and --signin-steps FILE (defines signedIn() and steps()) for sign-in.
//
// --signin-only: check (and with --signin-steps build) only signin.mjs;
//          --setup-sha256 is not needed. status: ready | compile | none.
// --status: read-only report of the local files; nothing is changed.
//
// Prints one JSON line. status: ready | not-ready | compile | none | status | error.
// `compile` lists the parts to write from the instructions and publish.

import { spawn, spawnSync } from 'node:child_process';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { resolveDataDir } from './vispector-data-dir.mjs';

const PREFLIGHT_TIMEOUT_MS = 60_000;
const PROBE_TIMEOUT_MS = 5_000;
const TEMPLATE = new URL('./vispector-signin-template.mjs', import.meta.url);
const SIGNIN_HASH = /^export const instructionsSha256 = '([\da-f]{64})';$/m;

const exists = async (path) => Boolean(await stat(path).catch(() => null));
const readOptional = (path) => readFile(path, 'utf8').catch((error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});
const stamp = (prefix, kind, hash) => `${prefix} vispector-test-${kind}-sha256: ${hash}`;
const firstLine = (text) => text?.split(/\r?\n/, 1)[0] ?? null;
const stripStamp = (text, prefix, kind) =>
  text.replace(new RegExp(`^${prefix} vispector-test-${kind}-sha256: [\\da-f]{64}\\r?\\n`), '');
// Hashes come from vis_get_test_notes; empty or null means no instructions.
const checkHash = (name, value) => {
  if (value === undefined || value === '' || value === 'null') return null;
  if (!/^[\da-f]{64}$/.test(value)) throw new Error(`--${name} must be the 64-character hash from vis_get_test_notes.`);
  return value;
};

async function readInputs() {
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries([
        'data-dir', 'setup-sha256', 'signin-sha256', 'app-url', 'start-command', 'preflight', 'signin-steps',
      ].map((name) => [name, { type: 'string' }])),
      'signin-only': { type: 'boolean' }, status: { type: 'boolean' },
    },
  });
  const mode = values.status ? 'status' : values['signin-only'] ? 'signin' : 'full';
  if (mode === 'status' && (values['app-url'] || values['signin-steps'])) throw new Error('--status changes nothing; do not pass files to publish.');
  if (mode === 'signin' && values['app-url']) throw new Error('--signin-only publishes only --signin-steps.');
  const setupHash = checkHash('setup-sha256', values['setup-sha256']);
  const signinHash = checkHash('signin-sha256', values['signin-sha256']);
  if (mode === 'full' && !setupHash) throw new Error('--setup-sha256 is required. Vispector has no setup instructions for this project.');
  if (values['signin-steps'] && !signinHash) throw new Error('--signin-steps requires --signin-sha256.');
  if (!values['app-url'] && (values['start-command'] || values.preflight)) {
    throw new Error('--start-command and --preflight are published with --app-url.');
  }
  return {
    ...await resolveDataDir({ explicit: values['data-dir'] }),
    mode,
    setupHash, signinHash,
    appUrl: values['app-url'], startCommand: values['start-command'],
    preflight: values.preflight, signinSteps: values['signin-steps'],
  };
}

function checkUrl(value) {
  const url = new URL(value);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('appUrl must be an HTTP(S) URL without credentials.');
  }
  return url.href.replace(/\/$/, '');
}

async function publishSetup(envDir, input) {
  const config = { testSetupSha256: input.setupHash, appUrl: checkUrl(input.appUrl) };
  if (input.startCommand?.trim()) config.startCommand = input.startCommand.trim();
  const preflightPath = join(envDir, 'preflight.sh');
  if (input.preflight) {
    const script = await readFile(input.preflight, 'utf8');
    if (!script.trim()) throw new Error('--preflight is empty.');
    const body = stripStamp(script, '#', 'setup').replace(/^#!.*\r?\n/, '');
    await writeFile(preflightPath, `${stamp('#', 'setup', input.setupHash)}\n${body}`, { mode: 0o700 });
  } else {
    await rm(preflightPath, { force: true });
  }
  await writeFile(join(envDir, 'config.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
}

// Wraps the agent's navigation block in the ready-made template.
async function publishSignin(envDir, input) {
  const steps = (await readFile(input.signinSteps, 'utf8')).trim();
  if (/^\s*(import|export)\b/m.test(steps) || /\brequire\s*\(|\bimport\s*\(/.test(steps)) {
    throw new Error('--signin-steps holds only navigation: no import, export or require.');
  }
  for (const name of ['signedIn', 'steps']) {
    if (!new RegExp(`async\\s+function\\s+${name}\\s*\\(`).test(steps)) {
      throw new Error(`--signin-steps must define async function ${name}().`);
    }
  }
  const module = (await readFile(TEMPLATE, 'utf8'))
    .replace('__INSTRUCTIONS_SHA256__', input.signinHash)
    .replace('  /* __NAVIGATION__ */', () => steps.replace(/^(?=.)/gm, '  '));
  const draft = join(envDir, 'signin.draft.mjs');
  await writeFile(draft, module, { mode: 0o600 });
  const check = spawnSync(process.execPath, ['--check', draft], { encoding: 'utf8' });
  if (check.status !== 0) {
    await rm(draft, { force: true });
    const detail = check.stderr.split('\n').filter((line) => /Error/.test(line))[0] ?? check.stderr.trim();
    throw new Error(`--signin-steps is not valid JavaScript: ${detail}`);
  }
  await rename(draft, join(envDir, 'signin.mjs'));
}

// State of the compiled files against the current texts: current | stale | missing | none.
async function inspect(envDir, input) {
  const configText = await readOptional(join(envDir, 'config.json'));
  const config = configText ? JSON.parse(configText) : null;
  const preflight = await readOptional(join(envDir, 'preflight.sh'));
  const setupMatches = config?.testSetupSha256 === input.setupHash
    && (preflight === null || firstLine(preflight) === stamp('#', 'setup', input.setupHash));
  const signin = await readOptional(join(envDir, 'signin.mjs'));
  const state = (hash, text, current) => (hash === null ? 'none' : current ? 'current' : text === null ? 'missing' : 'stale');
  return {
    config,
    setup: state(input.setupHash, configText, setupMatches),
    signin: state(input.signinHash, signin, SIGNIN_HASH.exec(signin ?? '')?.[1] === input.signinHash),
  };
}

// Removes compiled files whose source text changed; returns what to compile.
async function reconcile(envDir, input) {
  const compile = [];
  const { config, setup, signin } = await inspect(envDir, input);
  if (input.mode === 'full' && setup !== 'current') {
    await rm(join(envDir, 'config.json'), { force: true });
    await rm(join(envDir, 'preflight.sh'), { force: true });
    compile.push('setup');
  }
  if (signin !== 'current') await rm(join(envDir, 'signin.mjs'), { force: true });
  if (signin === 'stale' || signin === 'missing') compile.push('signin');
  return { compile, config };
}

function runPreflight(script, cwd, appUrl) {
  return new Promise((done) => {
    const child = spawn('bash', [script], {
      cwd, env: { ...process.env, APP_URL: appUrl }, stdio: ['ignore', 'pipe', 'pipe'], timeout: PREFLIGHT_TIMEOUT_MS,
    });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.on('error', (error) => done({ ok: false, output: error.message }));
    child.on('close', (code, signal) => done({
      ok: code === 0 && !signal,
      output: (signal ? `${output}\npreflight stopped by ${signal}` : output).trim().slice(-2000),
    }));
  });
}

async function probe(appUrl) {
  try {
    const response = await fetch(appUrl, { redirect: 'manual', signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    return { ok: true, output: `App HTTP ${response.status}: ${appUrl}` };
  } catch (error) {
    return { ok: false, output: `App unreachable: ${appUrl} (${error.cause?.code ?? error.message})` };
  }
}

async function run() {
  const input = await readInputs();
  const envDir = input.dataDir;
  if (input.mode === 'status') {
    const { config, setup, signin } = await inspect(envDir, input);
    const current = setup === 'current';
    return {
      status: 'status', dataDir: envDir, projectRoot: input.projectRoot,
      setup, appUrl: current ? config.appUrl : null, startCommand: current ? config.startCommand ?? null : null,
      preflight: current && await exists(join(envDir, 'preflight.sh')) ? join(envDir, 'preflight.sh') : null,
      signin, signinModule: signin === 'current' ? join(envDir, 'signin.mjs') : null,
      cacheDir: join(envDir, 'cache'),
    };
  }
  await mkdir(envDir, { recursive: true, mode: 0o700 });
  // Compiled per machine: never committed.
  if (!await exists(join(envDir, '.gitignore'))) await writeFile(join(envDir, '.gitignore'), '*\n');

  let { compile, config } = await reconcile(envDir, input);
  if (input.appUrl) await publishSetup(envDir, input);
  if (input.signinSteps) await publishSignin(envDir, input);
  ({ compile, config } = await reconcile(envDir, input));
  if (compile.length) return { status: 'compile', dataDir: envDir, compile };
  if (input.mode === 'signin') {
    if (input.signinHash === null) return { status: 'none', dataDir: envDir, signinModule: null };
    return { status: 'ready', dataDir: envDir, signinModule: join(envDir, 'signin.mjs') };
  }

  const preflightPath = join(envDir, 'preflight.sh');
  const signinPath = join(envDir, 'signin.mjs');
  const result = {
    dataDir: envDir,
    projectRoot: input.projectRoot,
    appUrl: config.appUrl,
    signinModule: input.signinHash ? signinPath : null,
    startCommand: config.startCommand ?? null,
    cacheDir: join(envDir, 'cache'),
  };
  const check = await exists(preflightPath)
    ? await runPreflight(preflightPath, input.projectRoot, config.appUrl)
    : await probe(config.appUrl);
  return { status: check.ok ? 'ready' : 'not-ready', ...result, output: check.output };
}

try {
  const result = await run();
  console.log(JSON.stringify(result));
  process.exitCode = { ready: 0, none: 0, status: 0, 'not-ready': 1, compile: 3 }[result.status];
} catch (error) {
  console.log(JSON.stringify({ status: 'error', message: error.message }));
  process.exitCode = 2;
}
