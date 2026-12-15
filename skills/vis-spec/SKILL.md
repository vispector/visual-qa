---
name: vis-spec
description: Show, create or edit a Vispector Visual QA specification, including its regions, screen-level assertion and test notes. Use when the user runs /vis-spec or asks to read or change a Vispector spec.
license: MIT
compatibility: Requires the Vispector local (stdio) and remote MCP servers, configured with a Vispector API key.
---

Usage: `/vis-spec <spec-slug> <show|create|add|update|remove|assert|test-notes> [region-id] [text] [--taxonomy-path <path>]`

Use only the MCP calls below. Do not search the filesystem.

## 1. Find the specification

`<spec-slug>` is the last part of the specification's path. It is never a
region ID.

1. Call local MCP `vis_get_context`. Keep `project_id` and `taxonomy_path`.
2. Choose SPEC_PATH:
   - `--taxonomy-path` given → `<path>/<spec-slug>`;
   - `taxonomy_path` already ends with `<spec-slug>` → `taxonomy_path`;
   - otherwise → `<taxonomy_path>/<spec-slug>`.

SPEC_PATH never starts with the project slug.

## 2. Do the one command the user gave

### add, update, remove

Call local MCP `vis_edit_region` once. Pass only what the user asked to
change. It keeps everything else. Never use `update_spec` for regions.

- add:
  `{"action":"add","taxonomy_path":"app/billing","region_id":"plan-panel","description":"Shows plan and renewal date"}`
- update:
  `{"action":"update","taxonomy_path":"app/billing","region_id":"plan-panel","description":"Shows current plan"}`
- add a check:
  `{"action":"update","taxonomy_path":"app/billing","region_id":"plan-panel","add_checks":[{"type":"text_contains","expected":"Renews"}]}`
- remove:
  `{"action":"remove","taxonomy_path":"app/billing","region_id":"plan-panel"}`

If the region ID is missing or unclear, ask. On an error, report its code and
message. Stop.

### show

Call remote MCP `get_spec` with
`{"project_id":"<project_id>","spec":{"taxonomy_path":"<SPEC_PATH>"}}`.
Print the spec, including `test_notes` and `semantic_context`. Stop.

### assert, test-notes

1. Call `get_spec` as in **show**. Keep `summary.project_spec_id` and
   `workspace_version`.
2. Call remote MCP `update_spec` once with exactly one field in
   `visual_spec_patch`, using the user's text unchanged (`""` clears it):
   - assert: `{"semantic_context":"<text>"}`
   - test-notes: `{"test_notes":"<text>"}`

   `{"project_id":"<project_id>","project_spec_id":"<project_spec_id>","visual_spec_patch":{"semantic_context":"<text>"},"expected_workspace_version":"<workspace_version>"}`
3. On a `conflict` error: call `get_spec` again, show the user the
   difference, and write only after they confirm.

### create

1. Call `get_spec` as in **show**. If the spec exists, report that. Stop.
2. Call remote MCP `list_specs` with `{"project_id":"<project_id>"}` and keep
   `workspace_version`.
3. Call remote MCP `create_spec` once with
   `{"project_id":"<project_id>","taxonomy_path":"<SPEC_PATH>","name":"<spec-slug>","visual_spec":{"spec":{"description":"<text>","status":"active"},"semantic_context":"","regions":[],"attentions":[]},"expected_workspace_version":"<workspace_version>","idempotency_key":"<new unique text>"}`.

## 3. Report

Say what changed. For regions, show `before` and `after`.

Never invent coordinates or findings. Save content taken from an image only
after the user confirms it.
