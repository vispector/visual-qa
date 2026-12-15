import assert from 'node:assert/strict';
import test from 'node:test';
import { editRegion } from './edit-region.mjs';

const region = (id, extra = {}) => ({
  region_id: id, description: `${id} area`, required: true, bbox: [1, 2, 300, 400], implementation_notes: `note ${id}`,
  attributes: { texts: ['Hi'], colors: { text: '#000000' }, appearance: ['flat'] },
  checks: [{ type: 'text_contains', expected: id, mandatory: true }], ...extra,
});

function setup(conflict = false) {
  const state = {
    visualSpec: {
      semantic_context: 'Keep me',
      regions: [
        region('header'), region('menu', { parent_region: 'header' }),
        region('footer', { checks: [{ type: 'position', reference_region: 'header', edges: 'L', mandatory: true }] }), region('logo'),
      ],
      attentions: [{ name: 'badge', region_name: 'logo', description: 'x', mandatory: true }],
    },
    writes: [],
  };
  const client = {
    async callTool(name, args) {
      if (name === 'get_spec') {
        if (args.spec.taxonomy_path !== 'app/home') throw new Error('Error executing tool get_spec: {"code": "not_found", "message": "spec not found"}');
        return { summary: { project_spec_id: 's1' }, visual_spec: structuredClone(state.visualSpec), workspace_version: 'ws-1' };
      }
      assert.equal(name, 'update_spec');
      if (conflict) throw new Error('Error executing tool update_spec: {"code": "conflict", "message": "workspace changed"}');
      state.writes.push(args);
      Object.assign(state.visualSpec, structuredClone(args.visual_spec_patch));
      return { visual_spec: structuredClone(state.visualSpec), workspace_version: 'ws-2' };
    },
  };
  const edit = (input, taxonomyPath = 'app/home') => editRegion(client, { projectId: 'p1', taxonomyPath }, input);
  const rejects = async (input, code, message = /./) => {
    await assert.rejects(edit(input), (error) => { assert.equal(error.code, code); assert.match(error.message, message); return true; });
    assert.equal(state.writes.length, 0, 'nothing is saved');
  };
  return { state, edit, rejects };
}

test('add, update and remove leave every other region untouched', async () => {
  const { state, edit } = setup();
  const original = structuredClone(state.visualSpec.regions);

  const added = await edit({ action: 'add', region_id: 'banner', description: 'Shows the plan' });
  assert.deepEqual(added.regions, ['header', 'menu', 'footer', 'logo', 'banner']);
  assert.equal(added.before, null);
  assert.equal(added.after.required, true);
  assert.deepEqual(state.visualSpec.regions.slice(0, 4), original);
  assert.deepEqual(state.writes[0], {
    project_id: 'p1', project_spec_id: 's1', expected_workspace_version: 'ws-1',
    visual_spec_patch: { regions: state.visualSpec.regions },
  });

  await edit({ action: 'update', region_id: 'menu', description: 'New text', colors: { background: '#FFFFFF' }, add_checks: [{ type: 'text_contains', expected: 'Plan' }] });
  assert.deepEqual(state.visualSpec.regions[1], {
    ...original[1], description: 'New text',
    attributes: { ...original[1].attributes, colors: { text: '#000000', background: '#FFFFFF' } },
    checks: [...original[1].checks, { type: 'text_contains', expected: 'Plan' }],
  });
  await edit({ action: 'update', region_id: 'menu', remove_checks: [1] });
  assert.deepEqual(state.visualSpec.regions[1].checks, [{ type: 'text_contains', expected: 'Plan' }]);

  const removed = await edit({ action: 'remove', region_id: 'banner' });
  assert.equal(removed.after, null);
  assert.deepEqual(state.visualSpec.regions.map((item) => item.region_id), ['header', 'menu', 'footer', 'logo']);
  assert.deepEqual([0, 2, 3].map((i) => state.visualSpec.regions[i]), [0, 2, 3].map((i) => original[i]));
  assert.equal(state.visualSpec.semantic_context, 'Keep me');
});

test('refuses edits that do not match the spec', async () => {
  const { edit, rejects } = setup();
  await rejects({ action: 'add', region_id: 'menu' }, 'REGION_EXISTS');
  await rejects({ action: 'update', region_id: 'nope', description: 'x' }, 'REGION_NOT_FOUND', /header, menu, footer, logo/);
  await rejects({ action: 'update', region_id: 'menu' }, 'INVALID_REGION', /at least one field/);
  await rejects({ action: 'remove', region_id: 'menu', description: 'x' }, 'INVALID_REGION', /deletes the whole region/);
  await rejects({ action: 'remove', region_id: 'header' }, 'REGION_IN_USE', /parent of region menu; position check of region footer/);
  await rejects({ action: 'remove', region_id: 'logo' }, 'REGION_IN_USE', /attention badge/);
  await rejects({ action: 'update', region_id: 'menu', remove_checks: [2] }, 'INVALID_REGION', /has 1 checks/);
  await rejects({ action: 'update', region_id: 'menu', add_checks: [{ type: 'position', reference_region: 'ghost', edges: 'L' }] }, 'REFERENCE_NOT_FOUND', /ghost/);
  await rejects({ action: 'update', region_id: 'menu', parent_region: 'menu' }, 'REFERENCE_NOT_FOUND');
  await assert.rejects(edit({ action: 'add', region_id: 'x' }, 'app/other'), { code: 'SPEC_NOT_FOUND' });
});

test('explains wrong field formats before anything is sent', async () => {
  const { rejects } = setup();
  const update = (fields) => ({ action: 'update', region_id: 'menu', ...fields });
  await rejects(update({ bbox: [300, 0, 10, 20] }), 'INVALID_REGION', /x1 < x2/);
  await rejects(update({ required: 'yes' }), 'INVALID_REGION', /true or false/);
  await rejects(update({ texts: 'Save' }), 'INVALID_REGION', /texts must be a list/);
  await rejects(update({ colors: { text: 'red' } }), 'INVALID_REGION', /#RRGGBB/);
  await rejects(update({ add_checks: [{ type: 'color', expected: '#FFFFFF' }] }), 'INVALID_REGION', /"role"/);
  await rejects(update({ add_checks: [{ type: 'offset' }] }), 'INVALID_REGION', /text_contains, color or position/);
});

test('saves nothing on a version conflict or while old offset checks remain', async () => {
  await setup(true).rejects({ action: 'update', region_id: 'menu', description: 'x' }, 'SAVE_CONFLICT', /Nothing was saved/);
  const { state, edit, rejects } = setup();
  state.visualSpec.regions[3].checks = [{ type: 'offset' }];
  await rejects({ action: 'update', region_id: 'menu', description: 'x' }, 'LEGACY_OFFSET_CHECKS', /logo/);
  assert.equal((await edit({ action: 'update', region_id: 'logo', remove_checks: [1] })).saved, true);
});
