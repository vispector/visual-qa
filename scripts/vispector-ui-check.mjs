#!/usr/bin/env node

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, resolve, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { VispectorMCP, key } from '../runtime/mcp.mjs'
import { submitInspection, waitForInspection } from '../runtime/upload-image.mjs'

const required = ['app-url', 'target-path', 'context-path', 'test-notes', 'actions-module']
const optional = ['signin-module', 'signin-sha256', 'output-dir', 'server-url']

function httpUrl(value, base) {
  const url = new URL(value, base)
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP(S) URL without embedded credentials.')
  }
  return url
}

function milliseconds(name, fallback) {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`${name} must be a positive integer in milliseconds.`)
  }
  return value
}

// Must match vispector-ui-cache: the cache stamps this hash of the spec notes
// on the first line of every actions.mjs it publishes.
const HASH_LINE = /^\/\/ vispector-test-notes-sha256: ([\da-f]{64})\r?\n/
const hashNotes = (notes) =>
  createHash('sha256').update(notes.replace(/\r\n?/g, '\n').trim()).digest('hex')

// Only a script published by vispector-ui-cache from these exact notes may run.
async function verifyPublished(filename, notes) {
  const stamped = HASH_LINE.exec(await readFile(resolve(filename), 'utf8'))?.[1]
  if (!stamped) {
    throw new Error(`${filename} was not published by vispector-ui-cache. Publish it, then run the returned actionsModule.`)
  }
  if (stamped !== hashNotes(notes)) {
    throw new Error(`${filename} was compiled from different test notes. Look it up again with vispector-ui-cache.`)
  }
}

async function importModule(filename, exportName) {
  const absolute = resolve(filename)
  if (!(await stat(absolute)).isFile()) throw new Error(`${filename} must be a local ESM file.`)
  const module = await import(pathToFileURL(absolute).href)
  if (typeof module[exportName] !== 'function') {
    throw new Error(`${filename} must export ${exportName} as a function.`)
  }
  return module
}
const loadModule = async (filename, exportName) => (await importModule(filename, exportName))[exportName]

// With --signin-sha256 (Vispector's test_signin_sha256), the module must have
// been built from those exact instructions.
async function loadSignIn(filename, expected) {
  const module = await importModule(filename, 'signIn')
  if (expected && module.instructionsSha256 !== expected) {
    throw new Error(`${filename} was built from other sign-in instructions. Run vis-setup signin.`)
  }
  return module.signIn
}

async function setup() {
  const { values } = parseArgs({
    options: {
      ...Object.fromEntries([...required, ...optional].map((name) => [name, { type: 'string' }])),
      'capture-only': { type: 'boolean' },
      'signin-only': { type: 'boolean' },
      'install-browser': { type: 'boolean' },
    },
  })
  if (values['install-browser']) return { installBrowser: true }
  if (values['signin-only']) return signinOnlySetup(values)
  for (const name of required) {
    if (!values[name]?.trim()) throw new Error(`--${name} is required.`)
  }
  for (const name of optional) {
    if (values[name] !== undefined && !values[name].trim()) throw new Error(`--${name} cannot be empty.`)
  }

  const appUrl = httpUrl(values['app-url'])
  const targetUrl = httpUrl(values['target-path'], appUrl)
  if (targetUrl.origin !== appUrl.origin) throw new Error('The target must share the app URL origin.')
  const inspection = values['capture-only'] ? null : inspectionOptions(values)

  const notesPath = resolve(values['test-notes'])
  if (!(await stat(notesPath)).isFile()) throw new Error('--test-notes must point to a local Markdown file.')
  const notes = await readFile(notesPath, 'utf8')
  if (!notes.trim()) throw new Error('--test-notes must contain the state and readiness notes.')
  await verifyPublished(values['actions-module'], notes)
  const runActions = await loadModule(values['actions-module'], 'runActions')
  if (values['signin-sha256'] && !values['signin-module']) throw new Error('--signin-sha256 requires --signin-module.')
  const signIn = values['signin-module'] && await loadSignIn(values['signin-module'], values['signin-sha256'])
  const { chromium } = await import('playwright')
  return {
    chromium, appUrl, targetUrl, runActions, signIn, notes, inspection,
    outputDir: resolve(values['output-dir'] ?? join(tmpdir(), 'vispector-ui-check')),
  }
}

// --signin-only: run only the published sign-in against the live app and
// capture the page it ends on. vis-setup uses it to prove a new signin.mjs.
async function signinOnlySetup(values) {
  for (const name of ['app-url', 'signin-module', 'signin-sha256']) {
    if (!values[name]?.trim()) throw new Error(`--signin-only requires --${name}.`)
  }
  const appUrl = httpUrl(values['app-url'])
  const targetUrl = httpUrl(values['target-path'] ?? '/', appUrl)
  if (targetUrl.origin !== appUrl.origin) throw new Error('The target must share the app URL origin.')
  const signIn = await loadSignIn(values['signin-module'], values['signin-sha256'])
  const { chromium } = await import('playwright')
  return {
    signinOnly: true, chromium, appUrl, targetUrl, signIn,
    outputDir: resolve(values['output-dir'] ?? join(tmpdir(), 'vispector-ui-check')),
  }
}

// --install-browser: download the Chromium build that matches this package's
// Playwright version into Playwright's shared browser cache.
function installBrowser() {
  const cli = join(dirname(createRequire(import.meta.url).resolve('playwright/package.json')), 'cli.js')
  const { status, error } = spawnSync(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' })
  if (error) throw error
  if (status !== 0) throw new Error('Chromium could not be installed.')
  console.log('Chromium is installed.')
}

async function launch(chromium) {
  try {
    return await chromium.launch()
  } catch (error) {
    if (!/Executable doesn't exist/.test(error.message)) throw error
    throw new Error('CHROMIUM_NOT_INSTALLED. Run vispector-ui-check --install-browser once, then retry.')
  }
}

function inspectionOptions(values) {
  const serverUrl = httpUrl(values['server-url'] ?? process.env.VISPECTOR_API_URL ?? 'http://127.0.0.1:8080')
  if (serverUrl.search || serverUrl.hash) throw new Error('The Vispector server URL cannot include a query or fragment.')
  serverUrl.pathname = serverUrl.pathname.replace(/\/+$/, '') + '/mcp/'
  const token = process.env.VISPECTOR_API_KEY
  if (!token?.trim()) throw new Error('VISPECTOR_API_KEY is required.')
  const interval = milliseconds('VISPECTOR_POLL_INTERVAL_MS', 5000)
  const timeout = milliseconds('VISPECTOR_INSPECTION_TIMEOUT_MS', 600000)

  return {
    interval, timeout,
    contextPath: values['context-path'].trim(),
    client: new VispectorMCP({ url: serverUrl.href, token }),
  }
}

let stage = 'setup'
try {
  const options = await setup()
  if (options.installBrowser) installBrowser()
  else await replay(options)
} catch (error) {
  console.error(`UI check failed during ${stage}: ${error.message ?? String(error)}`)
  process.exitCode = stage === 'setup' ? 2 : 1
}

async function replay(options) {
  const runDir = join(options.outputDir, `vispector-ui-check-${key()}`)
  let png
  const browser = await launch(options.chromium)
  try {
    const context = await browser.newContext()
    const page = await context.newPage()
    const input = { page, context, appUrl: options.appUrl, targetUrl: options.targetUrl }
    if (options.signIn) {
      stage = 'sign-in'
      await options.signIn(input)
    }
    if (options.signinOnly) {
      stage = 'capture'
      await mkdir(runDir, { recursive: true })
      const screenshotPath = join(runDir, 'signin.png')
      await page.screenshot({ path: screenshotPath, fullPage: true })
      console.log(`Sign-in confirmed: ${page.url()}`)
      console.log(`Screenshot saved: ${screenshotPath}`)
    } else {
      stage = 'actions'
      await page.goto(options.targetUrl.href, { waitUntil: 'domcontentloaded' })
      await options.runActions(input)

      stage = 'capture'
      await mkdir(runDir, { recursive: true })
      const screenshotPath = join(runDir, 'vispector-ui-check.png')
      png = await page.screenshot({ path: screenshotPath, fullPage: true })
      console.log(`Screenshot saved: ${screenshotPath}`)
      const notesPath = join(runDir, 'test-notes.md')
      await writeFile(notesPath, options.notes)
      console.log(`Test notes saved: ${notesPath}`)
    }
  } finally {
    await browser.close()
  }

  if (options.inspection) {
    stage = 'inspection'
    await inspect(options.inspection, png)
  }
}

async function inspect({ client, contextPath, interval, timeout }, png) {
  console.log(`Validating with Vispector context: ${contextPath}`)
  await client.connect()
  const accepted = await submitInspection(client, contextPath, {
    data_base64: png.toString('base64'),
    mime_type: 'image/png',
  })
  if (accepted?.inspection_id) {
    console.log(`Inspection accepted: ${accepted.inspection_id} (${accepted.status}); revision ${accepted.revision_id ?? 'unknown'}`)
  }
  const report = await waitForInspection(client, accepted, { interval, timeout, maxInterval: interval, strictDeadline: true })
  console.log('Vispector inspection report:')
  console.log(JSON.stringify({ ...report, inspection_id: accepted.inspection_id, context: contextPath }, null, 2))
  if (report.status !== 'completed') {
    console.error(`UI check failed during inspection: job ${report.status}.`)
    process.exitCode = 1
  }
}
