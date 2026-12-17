// Changes one region of a saved Visual QA spec. Vispector's update_spec
// replaces the whole region list, so the merge happens here: the caller names
// one region, and every other region is sent back exactly as it was read.

const LIST_FIELDS = ['texts', 'appearance'];
const PLAIN_FIELDS = ['description', 'implementation_notes', 'parent_region', 'required', 'bbox'];
const CHANGE_FIELDS = [...PLAIN_FIELDS, ...LIST_FIELDS, 'colors', 'add_checks', 'remove_checks'];
const HEX = /^#[\da-f]{6}$/i;

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const isText = (value) => typeof value === 'string' && value.trim() !== '';
const ids = (regions) => regions.map((region) => region.region_id);

// Vispector reports only that validation failed, so say here what is wrong.
function checkFields(input) {
  const bad = (message) => fail('INVALID_REGION', `${message} Nothing was saved.`);
  for (const name of ['description', 'implementation_notes']) {
    if (input[name] !== undefined && typeof input[name] !== 'string') bad(`${name} must be text.`);
  }
  if (input.required !== undefined && typeof input.required !== 'boolean') bad('required must be true or false.');
  if (input.parent_region != null && !isText(input.parent_region)) bad('parent_region must be a region ID or null.');
  const { bbox } = input;
  if (bbox != null && !(Array.isArray(bbox) && bbox.length === 4
    && bbox.every((n) => Number.isInteger(n) && n >= 0 && n <= 1000) && bbox[0] < bbox[2] && bbox[1] < bbox[3])) {
    bad('bbox must be [x1, y1, x2, y2] with integers from 0 to 1000, x1 < x2 and y1 < y2, or null.');
  }
  for (const name of LIST_FIELDS) {
    if (input[name] !== undefined && !(Array.isArray(input[name]) && input[name].every((item) => typeof item === 'string'))) bad(`${name} must be a list of texts.`);
  }
  if (input.colors !== undefined && !(input.colors && typeof input.colors === 'object' && !Array.isArray(input.colors)
    && Object.entries(input.colors).every(([role, color]) => role.trim() && (color === null || HEX.test(color))))) {
    bad('colors must map a role to #RRGGBB, for example {"background":"#FFFFFF"}.');
  }
  if (input.add_checks !== undefined && !Array.isArray(input.add_checks)) bad('add_checks must be a list of checks.');
  for (const check of input.add_checks ?? []) {
    if (check?.type === 'text_contains') {
      if (!isText(check.expected)) bad('A text_contains check needs: {"type":"text_contains","expected":"text"}.');
    } else if (check?.type === 'color') {
      if (!isText(check.role) || !HEX.test(check.expected ?? '')) bad('A color check needs: {"type":"color","role":"background","expected":"#RRGGBB"}.');
    } else if (check?.type === 'position') {
      if (!isText(check.reference_region) || !/^(?!O$)[LTRBO]+$/.test(check.edges ?? '')) bad('A position check needs: {"type":"position","reference_region":"<region-id>","edges":"L"}. edges uses L, T, R, B and optional O.');
    } else bad('Each check type must be text_contains, color or position.');
  }
  if (input.remove_checks !== undefined && !(Array.isArray(input.remove_checks) && input.remove_checks.every((n) => Number.isInteger(n) && n >= 1))) {
    bad('remove_checks must be a list of check numbers, starting at 1.');
  }
}

// Places that point at a region and would break if it were removed.
function usesOf(regionId, regions, attentions) {
  return [
    ...regions.filter((region) => region.region_id !== regionId).flatMap((region) => [
      ...(region.parent_region === regionId ? [`parent of region ${region.region_id}`] : []),
      ...((region.checks ?? []).some((check) => check.reference_region === regionId) ? [`position check of region ${region.region_id}`] : []),
    ]),
    ...attentions.filter((item) => item.region_name === regionId).map((item) => `attention ${item.name}`),
  ];
}

function changed(region, input) {
  const next = structuredClone(region);
  for (const name of PLAIN_FIELDS) if (input[name] !== undefined) next[name] = input[name];
  if (next.parent_region === null) delete next.parent_region;
  next.attributes = { texts: [], colors: {}, appearance: [], ...next.attributes };
  for (const name of LIST_FIELDS) if (input[name] !== undefined) next.attributes[name] = input[name];
  if (input.colors) next.attributes.colors = { ...next.attributes.colors, ...input.colors };
  const checks = next.checks ?? [];
  const drop = new Set(input.remove_checks ?? []);
  const outside = [...drop].find((n) => n > checks.length);
  if (outside) fail('INVALID_REGION', `Region ${region.region_id} has ${checks.length} checks; there is no check ${outside}. Nothing was saved.`);
  next.checks = [...checks.filter((_, index) => !drop.has(index + 1)), ...(input.add_checks ?? [])];
  return next;
}

/** Returns the full region list with exactly one region added, changed or removed. */
export function applyRegionEdit(visualSpec, input) {
  const regions = visualSpec.regions ?? [];
  const attentions = visualSpec.attentions ?? [];
  const { action, region_id: regionId } = input;
  if (!['add', 'update', 'remove'].includes(action)) fail('INVALID_REGION', "action must be 'add', 'update' or 'remove'.");
  if (!isText(regionId) || regionId !== regionId.trim()) fail('INVALID_REGION', 'region_id is required.');
  const index = regions.findIndex((region) => region.region_id === regionId);
  const known = `Regions in this spec: ${ids(regions).join(', ') || 'none'}.`;
  if (action === 'add' && index >= 0) fail('REGION_EXISTS', `Region ${regionId} already exists. Use action update to change it.`);
  if (action !== 'add' && index < 0) fail('REGION_NOT_FOUND', `There is no region ${regionId}. ${known}`);

  const given = CHANGE_FIELDS.filter((name) => input[name] !== undefined);
  if (action === 'remove') {
    if (given.length) fail('INVALID_REGION', `action remove deletes the whole region. Do not pass ${given.join(', ')}; to change the region, use action update.`);
    const uses = usesOf(regionId, regions, attentions);
    if (uses.length) fail('REGION_IN_USE', `Region ${regionId} was not removed. It is used by: ${uses.join('; ')}. Ask the user what to do with these first.`);
    return { before: regions[index], after: null, regions: regions.filter((_, i) => i !== index) };
  }
  if (!given.length && action === 'update') fail('INVALID_REGION', `Pass at least one field to change: ${CHANGE_FIELDS.join(', ')}.`);
  checkFields(input);

  const before = index < 0 ? null : regions[index];
  const after = changed(before ?? { region_id: regionId, description: '', required: true, bbox: null, checks: [] }, input);
  const next = before ? regions.map((region, i) => (i === index ? after : region)) : [...regions, after];
  for (const target of [input.parent_region, ...(input.add_checks ?? []).map((check) => check.reference_region)]) {
    if (target != null && (target === regionId || !ids(next).includes(target))) fail('REFERENCE_NOT_FOUND', `${target} is not another region of this spec. ${known} Nothing was saved.`);
  }
  return { before, after, regions: next };
}

function remoteError(error, taxonomyPath) {
  const text = String(error?.message ?? error);
  let code = null;
  try { code = JSON.parse(text.replace(/^Error executing tool [\w.-]+:\s*/, '')).code; } catch { /* plain text */ }
  if (code === 'not_found') fail('SPEC_NOT_FOUND', `There is no specification at ${taxonomyPath}.`);
  if (code === 'conflict') fail('SAVE_CONFLICT', 'The project changed at the same time. Nothing was saved. Read the spec again, show the user the difference, and ask before trying again.');
  if (code === 'invalid_argument') fail('INVALID_REGION', 'Vispector rejected the region. Nothing was saved. Check the field formats in the tool description.');
  throw error;
}

export async function editRegion(client, { projectId, taxonomyPath }, input) {
  const remote = (name, args) => client.callTool(name, args).catch((error) => remoteError(error, taxonomyPath));
  const spec = await remote('get_spec', {
    project_id: projectId, spec: { taxonomy_path: taxonomyPath }, revision: { view: 'workspace' },
  });
  const edit = applyRegionEdit(spec.visual_spec, input);
  const legacy = edit.regions.filter((region) => (region.checks ?? []).some((check) => check.type === 'offset'));
  if (legacy.length) {
    fail('LEGACY_OFFSET_CHECKS', `Nothing was saved. These regions still have old offset checks that must be recreated as position checks: ${ids(legacy).join(', ')}. Ask the user to approve the replacement.`);
  }
  const saved = await remote('update_spec', {
    project_id: projectId, project_spec_id: spec.summary.project_spec_id,
    visual_spec_patch: { regions: edit.regions }, expected_workspace_version: spec.workspace_version,
  });
  const savedRegions = saved.visual_spec?.regions ?? [];
  const missing = ids(edit.regions).filter((id) => !ids(savedRegions).includes(id));
  if (missing.length || savedRegions.length !== edit.regions.length) {
    fail('SAVE_MISMATCH', `The saved regions differ from what was sent (missing: ${missing.join(', ') || 'none'}). Tell the user to check the specification.`);
  }
  return {
    saved: true, action: input.action, taxonomy_path: taxonomyPath, region_id: input.region_id,
    before: edit.before, after: savedRegions.find((region) => region.region_id === input.region_id) ?? null,
    regions: ids(savedRegions), workspace_version: saved.workspace_version,
  };
}
