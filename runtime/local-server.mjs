#!/usr/bin/env node
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { editRegion } from './edit-region.mjs';
import { readImage, VispectorMCP, sleep } from './mcp.mjs';

const PROTOCOL_VERSION = '2025-03-26';
const SLUG = /^[a-z0-9]+(?:[-_][a-z0-9]+)*$/;
const CONTEXT = { value: null };

function toolError(code, message) {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ code, message }) }] };
}

function parseToolError(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (/Set VISPECTOR_API_KEY/i.test(message)) return { code: 'AUTH_NOT_CONFIGURED', message: 'Set VISPECTOR_API_KEY (and VISPECTOR_MCP_URL to override the default endpoint) in the local MCP server environment.' };
  try {
    const parsed = JSON.parse(message.replace(/^Error executing tool [\w.-]+:\s*/, ''));
    if (parsed && parsed.code === 'not_found' && /taxonomy path/i.test(String(parsed.message || ''))) {
      return { code: 'TAXONOMY_PATH_NOT_FOUND', message: 'The project exists, but no folder or spec exists at that path. Check the spelling, or run /vis-context show to list the available paths.' };
    }
    if (parsed && typeof parsed.code === 'string') {
      const code = ({ not_found: 'PROJECT_NOT_FOUND', permission_denied: 'PROJECT_ACCESS_DENIED', invalid_argument: 'INVALID_CONTEXT', invalid_spec: 'INVALID_SPEC_CONFIG', image_too_large: 'IMAGE_TOO_LARGE', invalid_image: 'UNSUPPORTED_IMAGE', unsupported_image: 'UNSUPPORTED_IMAGE', image_not_found: 'IMAGE_NOT_FOUND', concurrency_limit: 'CONCURRENCY_LIMIT', rate_limited: 'RATE_LIMITED', insufficient_credits: 'INSUFFICIENT_CREDITS', admission_conflict: 'ADMISSION_CONFLICT', billing_unavailable: 'BILLING_UNAVAILABLE', unsupported_project_type: 'UNSUPPORTED_PROJECT_TYPE' })[parsed.code] || 'UPLOAD_FAILED';
      const safe = {
        PROJECT_NOT_FOUND: 'No project with that slug is accessible to this API key. Context was not changed. Run /vis-context list to see available projects.',
        PROJECT_ACCESS_DENIED: 'The API key does not have permission for this project operation.',
        INVALID_CONTEXT: 'The project or taxonomy context is invalid.',
        INVALID_SPEC_CONFIG: 'Vispector rejected its configured UI decomposer specification because its parameter declarations are invalid.',
        IMAGE_TOO_LARGE: 'Image exceeds the configured upload limit.',
        UNSUPPORTED_IMAGE: 'Vispector rejected the image format or content.',
        IMAGE_NOT_FOUND: 'The image path or requested inspection was not found.',
        CONCURRENCY_LIMIT: 'The organization has reached its concurrent inspection limit. Wait for an active inspection to finish.',
        RATE_LIMITED: 'The inspection admission rate limit has been reached. Try again later.',
        INSUFFICIENT_CREDITS: 'The organization has insufficient credits for this inspection.',
        ADMISSION_CONFLICT: 'The inspection admission conflicted with an existing request.',
        BILLING_UNAVAILABLE: 'The billing service is unavailable.',
        UNSUPPORTED_PROJECT_TYPE: 'The project type is not supported for billing.',
        UPLOAD_FAILED: 'Vispector could not complete the image operation.',
      }[code];
      return { code, message: safe };
    }
  } catch { /* map the public text below */ }
  if (/MCP HTTP 403|access_denied|permission_denied/i.test(message)) return { code: 'PROJECT_ACCESS_DENIED', message: 'The API key does not have permission for this project operation.' };
  if (/MCP HTTP 401|authentication required|unauthorized/i.test(message)) return { code: 'AUTH_NOT_CONFIGURED', message: 'Vispector authentication failed. Check the API key configuration.' };
  if (/permission_denied|access denied|forbidden/i.test(message)) return { code: 'PROJECT_ACCESS_DENIED', message: 'The API key does not have access to this project or operation.' };
  if (/not_found|not found/i.test(message)) return { code: 'PROJECT_NOT_FOUND', message: 'The project was not found or is not accessible.' };
  return { code: 'UPLOAD_FAILED', message: 'Vispector could not complete the operation.' };
}

async function findProject(slug, client) {
  let project;
  let cursor;
  do {
    const page = await client.callTool('list_projects', { page: { limit: 100, ...(cursor ? { cursor } : {}) } });
    project = (page.items || []).find((item) => item.slug === slug);
    cursor = page.next_cursor || undefined;
  } while (!project && cursor);
  return project;
}

async function resolveContext(input, client) {
  const value = String(input.context || '').trim();
  if (!value || value.includes('\\') || value.includes('%') || value.includes('::')) {
    throw Object.assign(new Error('Context must be project-slug[/taxonomy/prefix].'), { code: 'INVALID_CONTEXT' });
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..' || !SLUG.test(part))) {
    throw Object.assign(new Error('Project and taxonomy segments must be lowercase stable slugs.'), { code: 'INVALID_CONTEXT' });
  }
  const slug = parts[0];
  if (!SLUG.test(slug)) throw Object.assign(new Error('Project slug is malformed.'), { code: 'INVALID_CONTEXT' });
  const taxonomyPath = parts.slice(1).join('/');
  await client.connect();

  let project = await findProject(slug, client);
  let projectCreated = false;
  if (!project) {
    if (input.create_if_missing !== true) {
      throw Object.assign(new Error('Project not found or not accessible. Confirm creation before retrying with create_if_missing=true.'), { code: 'PROJECT_NOT_FOUND' });
    }
    project = await client.callTool('create_project', {
      name: slug, slug, project_type: 'visual-qa', idempotency_key: randomUUID(),
    });
    projectCreated = true;
  }
  const next = {
    project_id: project.project_id || project.id,
    project_slug: slug,
    project_created: projectCreated,
    taxonomy_path: taxonomyPath,
    revision_id: project.active_revision_id || null,
    workspace_version: project.workspace_version || null,
  };
  if (!next.project_id) throw Object.assign(new Error('Project response did not include an identifier.'), { code: 'PROJECT_NOT_FOUND' });
  CONTEXT.value = next;
  return next;
}

async function poll(client, accepted) {
  if (!accepted?.inspection_id) throw new Error('Vispector did not return an inspection ID.');
  const interval = Math.max(250, Number(process.env.VISPECTOR_POLL_INTERVAL_MS || 1500));
  const timeout = Math.max(interval, Number(process.env.VISPECTOR_POLL_TIMEOUT_MS || 120000));
  const started = Date.now();
  let delay = interval;
  while (Date.now() - started < timeout) {
    await sleep(delay);
    const state = await client.callTool('get_inspection', { inspection_id: accepted.inspection_id });
    if (['completed', 'failed', 'aborted'].includes(state.status)) {
      if (state.status === 'failed') {
        return {
          inspection_id: accepted.inspection_id,
          status: 'failed',
          error_code: state.error_code || 'inspection_execution_error',
          execution_error: 'Inspection failed. The detailed backend error was omitted.',
          revision_id: state.revision_id || accepted.revision_id,
          workspace_version: state.workspace_version || accepted.workspace_version,
        };
      }
      return { ...state, revision_id: state.revision_id || accepted.revision_id, workspace_version: state.workspace_version || accepted.workspace_version };
    }
    if (!['scheduled', 'running'].includes(state.status)) throw new Error(`Unsupported inspection status: ${state.status}`);
    delay = Math.min(Math.round(delay * 1.5), 10000);
  }
  const error = new Error(`Inspection timed out. Inspection ${accepted.inspection_id} remains available for polling; do not resubmit the image.`);
  error.code = 'INSPECTION_TIMEOUT';
  throw error;
}

function sanitizeResult(value, imageBase64, secret = process.env.VISPECTOR_API_KEY || process.env.VISPECTOR_MCP_TOKEN || '') {
  if (typeof value === 'string') {
    let text = value;
    if (imageBase64) text = text.replaceAll(imageBase64, '[image data omitted]');
    if (secret) text = text.replaceAll(secret, '[credential omitted]');
    return text;
  }
  if (Array.isArray(value)) return value.map((item) => sanitizeResult(item, imageBase64, secret));
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) {
      if (/^(data_base64|image_bytes|authorization|api_key|access_token)$/i.test(key)) continue;
      result[key] = sanitizeResult(item, imageBase64, secret);
    }
    return result;
  }
  return value;
}

function inspectScope(input, projectId) {
  const context = projectId ? { project_id: projectId, taxonomy_path: '' } : CONTEXT.value;
  if (!context) throw Object.assign(new Error('Set a Vispector project context before inspection.'), { code: 'CONTEXT_NOT_SET' });
  const scope = input.taxonomy_path === undefined ? context.taxonomy_path : String(input.taxonomy_path).replace(/^\/+|\/+$/g, '');
  if (scope && scope.split('/').some((part) => !SLUG.test(part))) throw Object.assign(new Error('Taxonomy scope must contain lowercase stable slugs.'), { code: 'INVALID_CONTEXT' });
  if (!scope) throw Object.assign(new Error('Inspection requires a taxonomy folder or specification; the project root has no inspectable scope.'), { code: 'NO_SPECS' });
  return { projectId: context.project_id, scope };
}

// With `project` (a slug) the read uses that project without changing the
// context; without a taxonomy_path it returns only the project-level texts.
async function getTestNotes(input, client) {
  let projectId;
  let scope;
  if (input.project !== undefined) {
    const slug = String(input.project).trim();
    if (!SLUG.test(slug)) throw Object.assign(new Error('Project must be a lowercase project slug.'), { code: 'INVALID_CONTEXT' });
    await client.connect();
    const project = await findProject(slug, client);
    if (!project) throw Object.assign(new Error('Project not found or not accessible.'), { code: 'PROJECT_NOT_FOUND' });
    projectId = project.project_id || project.id;
    scope = input.taxonomy_path === undefined ? null : inspectScope(input, projectId).scope;
  } else {
    ({ projectId, scope } = inspectScope(input));
  }
  await client.connect();
  const specs = [];
  let cursor;
  let workspaceVersion = null;
  let specCount = 0;
  while (scope) {
    const page = await client.callTool('list_specs', {
      project_id: projectId,
      subtree: { taxonomy_path: scope },
      include_test_notes: true,
      ...(cursor ? { page: { cursor } } : {}),
    });
    if (cursor && page.workspace_version !== workspaceVersion) {
      throw Object.assign(new Error('Workspace changed while reading test notes. Read the notes again.'), { code: 'WORKSPACE_CHANGED' });
    }
    workspaceVersion = page.workspace_version;
    specCount += page.items.length;
    for (const spec of page.items) {
      if (typeof spec.test_notes === 'string' && spec.test_notes.trim()) {
        specs.push({ taxonomy_path: spec.taxonomy_path, test_notes: spec.test_notes });
      }
    }
    cursor = page.next_cursor;
    if (!cursor) break;
  }
  // Project-level replay environment (Markdown), read by vis-setup and vis-test.
  const project = await client.callTool('get_project', { project_id: projectId });
  const text = (value) => (typeof value === 'string' && value.trim() ? value : null);
  // Hashes are computed by Vispector on save; null means no instructions.
  const hash = (field) => (text(project?.[field]) && /^[\da-f]{64}$/.test(project?.[`${field}_sha256`]) ? project[`${field}_sha256`] : null);
  const note = scope && !specCount
    ? 'No spec exists at or below this path, so there are no notes to read. Check the path spelling; this is not the same as a spec with empty notes.'
    : undefined;
  return {
    project_id: projectId, taxonomy_path: scope, workspace_version: workspaceVersion,
    ...(note ? { note } : {}),
    test_setup: text(project?.test_setup), test_setup_sha256: hash('test_setup'),
    test_signin: text(project?.test_signin), test_signin_sha256: hash('test_signin'),
    specs,
  };
}

async function changeRegion(input, client) {
  const { projectId, scope } = inspectScope(input);
  await client.connect();
  return editRegion(client, { projectId, taxonomyPath: scope }, input);
}

const REPLAY = fileURLToPath(new URL('../scripts/vispector-replay.mjs', import.meta.url));
const shellQuote = (value) => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

// Writes everything the replay needs to a job file, so that no note, hash or
// credential passes through the model, and returns the command that uses it.
async function prepareReplay(input, client) {
  const mode = input.mode || 'test';
  if (!['test', 'signin', 'show'].includes(mode)) throw Object.assign(new Error("mode must be 'test', 'signin' or 'show'."), { code: 'INVALID_CONTEXT' });
  if (mode === 'test' && input.project !== undefined) {
    throw Object.assign(new Error('mode test uses the active context. Set it with vis_set_context instead of passing project.'), { code: 'INVALID_CONTEXT' });
  }
  if (mode !== 'test' && input.taxonomy_path !== undefined) {
    throw Object.assign(new Error(`mode ${mode} works on a project; do not pass taxonomy_path.`), { code: 'INVALID_CONTEXT' });
  }
  if (!CONTEXT.value && input.project === undefined) throw Object.assign(new Error('Set a Vispector project context first.'), { code: 'CONTEXT_NOT_SET' });
  const projectSlug = input.project === undefined ? CONTEXT.value.project_slug : String(input.project).trim();
  const read = await getTestNotes(mode === 'test' ? { taxonomy_path: input.taxonomy_path } : { project: projectSlug }, client);

  if (mode !== 'show' && !read.test_setup_sha256) throw Object.assign(new Error('Vispector has no setup instructions (test_setup) for this project.'), { code: 'NO_TEST_SETUP' });
  if (mode === 'signin' && !read.test_signin_sha256) throw Object.assign(new Error('Vispector has no sign-in instructions (test_signin) for this project.'), { code: 'NO_TEST_SIGNIN' });
  let spec = null;
  if (mode === 'test') {
    spec = read.specs.find((item) => item.taxonomy_path === read.taxonomy_path) ?? (read.specs.length === 1 ? read.specs[0] : null);
    if (!spec && !read.specs.length) throw Object.assign(new Error(`No specification at ${read.taxonomy_path} has test notes. Add them with vis-spec.`), { code: 'NO_TEST_NOTES' });
    if (!spec) throw Object.assign(new Error(`Ask the user which specification to test, then pass it as taxonomy_path: ${read.specs.map((item) => item.taxonomy_path).join(', ')}`), { code: 'CHOOSE_SPEC' });
  }

  const directory = await mkdtemp(join(tmpdir(), 'vispector-job-'));
  const path = join(directory, 'job.json');
  await writeFile(path, JSON.stringify({
    id: randomUUID(), mode, serverUrl: String(client.url).replace(/\/mcp\/?$/, ''), projectId: read.project_id,
    testSetup: read.test_setup, testSetupSha256: read.test_setup_sha256,
    testSignin: read.test_signin, testSigninSha256: read.test_signin_sha256,
    ...(spec ? {
      contextPath: `${projectSlug}/${spec.taxonomy_path}`, taxonomyPath: spec.taxonomy_path,
      workspaceVersion: read.workspace_version, testNotes: spec.test_notes,
    } : {}),
  }), { mode: 0o600 });
  return {
    command: `node ${shellQuote(REPLAY)} ${shellQuote(path)}`,
    next: 'Run this command in the app folder and follow the NEXT line it prints.',
    project: projectSlug, ...(spec ? { taxonomy_path: spec.taxonomy_path, workspace_version: read.workspace_version } : {}),
  };
}

async function uploadImage(input, client) {
  const mode = input.mode || 'discover';
  let image;
  try {
    image = await readImage(input.path);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') throw Object.assign(new Error('Image path does not exist.'), { code: 'IMAGE_NOT_FOUND' });
    if (/exceeds|limit/i.test(error?.message || '')) throw Object.assign(new Error('Image exceeds the configured upload limit.'), { code: 'IMAGE_TOO_LARGE' });
    if (/Only valid PNG/i.test(error?.message || '')) throw Object.assign(new Error('Only PNG, JPEG, and WebP images are supported.'), { code: 'UNSUPPORTED_IMAGE' });
    throw Object.assign(new Error('Image path must point to a readable regular image file.'), { code: 'IMAGE_NOT_FOUND' });
  }
  await client.connect();
  const encoded = { data_base64: image.bytes.toString('base64'), mime_type: image.mime };
  let accepted;
  if (mode === 'discover') {
    const hint = input.query?.trim()
      ? `Discover visible UI regions relevant to this semantic query, including nested elements: ${input.query.trim()}`
      : 'Discover all visible UI regions, including nested elements, and describe their visible content and relationships.';
    const { grid = 20, alignment_tolerance = 1 } = input;
    if (!Number.isInteger(grid) || grid < 1 || grid > 1000) {
      throw Object.assign(new Error('grid must be an integer from 1 to 1000 pixels.'), { code: 'INVALID_CONTEXT' });
    }
    if (!Number.isInteger(alignment_tolerance) || alignment_tolerance < 0 || alignment_tolerance > 1000) {
      throw Object.assign(new Error('alignment_tolerance must be an integer from 0 to 1000 grid cells.'), { code: 'INVALID_CONTEXT' });
    }
    accepted = await client.callTool('decompose_ui', { input: {
      image: encoded, hint, grid, alignment_tolerance, idempotency_key: randomUUID(),
    } });
  } else if (mode === 'inspect') {
    const { projectId, scope } = inspectScope(input);
    accepted = await client.callTool('run_inspect', { input: {
      project_id: projectId,
      taxonomy_path: scope,
      image: encoded,
      idempotency_key: randomUUID(),
    } });
  } else {
    throw Object.assign(new Error("mode must be 'discover' or 'inspect'."), { code: 'INVALID_CONTEXT' });
  }
  return sanitizeResult(await poll(client, accepted), encoded.data_base64);
}

const TOOLS = [
  {
    name: 'vis_set_context',
    description: 'Select process-local context using project-slug[/taxonomy/prefix]. Existing projects are selected directly. A missing project is created only when create_if_missing=true; set that flag only after explicit user confirmation. The taxonomy prefix is a logical scope and need not exist yet.',
    inputSchema: { type: 'object', properties: {
      context: { type: 'string', description: 'Required: project-slug[/taxonomy/prefix].' },
      create_if_missing: { type: 'boolean', description: 'Optional; default false. Set true only after the user explicitly confirms creating a missing Visual QA project named from the project slug.' },
    }, required: ['context'] },
  },
  { name: 'vis_get_context', description: 'Return the current process-local Vispector project context. Use the vis-context skill for workflow guidance.', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'vis_get_test_notes',
    description: 'Read the UI replay inputs for the active scope, or for `project` (a slug; does not change the context; without taxonomy_path only project-level values): the project test_setup and test_signin (Markdown environment and sign-in steps) with their Vispector-computed test_setup_sha256 and test_signin_sha256 (null when there are no instructions) and each specification\'s test_notes. A taxonomy path override applies to this read only.',
    inputSchema: { type: 'object', properties: { project: { type: 'string' }, taxonomy_path: { type: 'string' } } },
  },
  {
    name: 'vis_prepare_replay',
    description: 'Prepare a UI replay and return one shell command to run in the app folder. mode test (default) uses the active context; signin and show work on a project. Use the vis-test or vis-setup skill for workflow guidance.',
    inputSchema: { type: 'object', properties: {
      mode: { type: 'string', enum: ['test', 'signin', 'show'] },
      project: { type: 'string', description: 'Project slug. Only for signin and show.' },
      taxonomy_path: { type: 'string', description: 'Specification to test instead of the active one. Only for test.' },
    } },
  },
  {
    name: 'vis_edit_region',
    description: 'Add, update or remove ONE region of a saved specification. All other regions and all fields you do not pass stay unchanged. Saves immediately. Use this instead of update_spec for regions, because update_spec deletes every region missing from its list.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['add', 'update', 'remove'] },
      region_id: { type: 'string' },
      taxonomy_path: { type: 'string', description: 'Path of the specification, without the project. Default: the active context.' },
      description: { type: 'string' },
      required: { type: 'boolean', description: 'Default true for a new region.' },
      bbox: { type: ['array', 'null'], items: { type: 'integer' }, description: '[x1, y1, x2, y2], each 0 to 1000.' },
      texts: { type: 'array', items: { type: 'string' }, description: 'Replaces the listed texts.' },
      appearance: { type: 'array', items: { type: 'string' }, description: 'Replaces the appearance notes.' },
      colors: { type: 'object', description: 'Role to #RRGGBB. Other roles stay.' },
      implementation_notes: { type: 'string' },
      parent_region: { type: ['string', 'null'] },
      add_checks: { type: 'array', items: { type: 'object' }, description: 'Checks to append: {"type":"text_contains","expected":"Save"}, {"type":"color","role":"background","expected":"#FFFFFF"} or {"type":"position","reference_region":"header","edges":"L"}.' },
      remove_checks: { type: 'array', items: { type: 'integer' }, description: 'Numbers of the checks to remove, starting at 1.' },
    }, required: ['action', 'region_id'] },
  },
  {
    name: 'vis_upload_image',
    description: 'Read an image path locally and submit its bytes to authenticated remote Vispector MCP without putting image bytes or base64 in model context. Use mode discover for region discovery or inspect for saved-spec inspection. Use the vis-image or vis-test skill for workflow guidance.',
    inputSchema: { type: 'object', properties: {
      path: { type: 'string' }, mode: { type: 'string', enum: ['discover', 'inspect'] },
      query: { type: 'string' }, taxonomy_path: { type: 'string' },
      grid: { type: 'integer', minimum: 1, maximum: 1000, description: 'Grid size in pixels for discovery. Defaults to 20.' },
      alignment_tolerance: { type: 'integer', minimum: 0, maximum: 1000, description: 'Default allowed deviation in grid cells for discovery. Defaults to 1.' },
    }, required: ['path'] },
  },
];

async function callLocalTool(name, args, client) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return toolError('INVALID_CONTEXT', 'Tool arguments must be an object.');
  try {
    let value;
    if (name === 'vis_get_context') {
      if (!CONTEXT.value) return toolError('CONTEXT_NOT_SET', 'No project context has been selected in this server process.');
      value = CONTEXT.value;
    } else if (name === 'vis_set_context' || name === 'vis_get_test_notes' || name === 'vis_prepare_replay' || name === 'vis_edit_region' || name === 'vis_upload_image') {
      client ||= new VispectorMCP();
      if (name === 'vis_set_context') value = await resolveContext(args, client);
      else if (name === 'vis_get_test_notes') value = await getTestNotes(args, client);
      else if (name === 'vis_prepare_replay') value = await prepareReplay(args, client);
      else if (name === 'vis_edit_region') value = await changeRegion(args, client);
      else value = await uploadImage(args, client);
    }
    else return toolError('INVALID_CONTEXT', `Unknown tool '${name}'.`);
    return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value };
  } catch (error) {
    if (error?.code) return toolError(error.code, error.message);
    const mapped = parseToolError(error);
    return toolError(mapped.code, mapped.message);
  }
}

export async function handleMessage(message, client = null) {
  const { id, method, params = {} } = message;
  if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
  if (method === 'initialize') return { jsonrpc: '2.0', id, result: {
    protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
    capabilities: { tools: {} },
    serverInfo: { name: 'vispector-local', version: '0.3.1' },
  } };
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    const result = await callLocalTool(params.name, params.arguments || {}, client);
    return { jsonrpc: '2.0', id, result };
  }
  if (id === undefined) return null;
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

const invokedPath = process.argv[1] ? realpathSync(resolve(process.argv[1])) : null;
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let inputClosed = false;
  let pendingRequests = 0;
  let shuttingDown = false;

  const exitWhenDrained = () => {
    if (inputClosed && pendingRequests === 0 && !shuttingDown) {
      shuttingDown = true;
      process.stdout.end(() => process.exit(0));
    }
  };

  input.on('close', () => {
    inputClosed = true;
    exitWhenDrained();
  });

  input.on('line', async (line) => {
    pendingRequests += 1;
    try {
      const message = JSON.parse(line);
      const response = await handleMessage(message);
      if (response && !inputClosed) process.stdout.write(`${JSON.stringify(response)}\n`);
    } catch {
      if (!inputClosed) process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON-RPC message.' } })}\n`);
    } finally {
      pendingRequests -= 1;
      exitWhenDrained();
    }
  });
}
