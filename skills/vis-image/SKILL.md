---
name: vis-image
description: Discover visible UI regions in a screenshot with Vispector and optionally propose new or changed Visual QA specifications. Use when the user runs /vis-image, or gives an image and asks what UI regions it contains or to draft a spec from it.
license: MIT
compatibility: Requires the Vispector local (stdio) and remote MCP servers, configured with a Vispector API key.
---

Usage: `/vis-image <image-path> [all|"<query>"] [as <spec-name>] [grid <px>] [tolerance <cells>] [save]`

Use only the MCP calls below. Do not search the filesystem. Never read,
print or encode image bytes yourself.

## 1. Discover

1. If `as <spec-name>` names an existing spec, call `get_spec` first and use
   its `grid` and `alignment_tolerance`.
2. Call local MCP `vis_upload_image` with `mode: "discover"`, the image
   path, and:
   - `all` → broad discovery; `"<query>"` → guided discovery (not a test);
   - `grid` (1–1000 px, default 20) and `alignment_tolerance` (0–1000
     cells, default 1).
3. If the target is found only after discovery and its grid settings
   differ, run discovery once more with its settings.

Any read or discovery error → report code and message in one sentence. Stop.
Do not retry or diagnose.

## 2. Preview (no writes)

- No `as`, no `save` → show the observations. Stop.
- `as <spec-name>` → match an existing spec (`get_spec`) or show a create
  preview at `<scope>/<spec-slug>`. Stop.
- `save` → call `list_specs` for the scope (all pages) and `get_spec` for
  each match. Show:
  - creates (full path with the new slug, and the exact `name`);
  - updates, with exact field changes;
  - unchanged items and conflicts.

Preview rules:

- Keep existing test notes, `semantic_context`, regions and specs.
  Something missing from the image is never a reason to delete.
- New spec: leave `semantic_context` empty unless the user gives one.
- Use returned `position_checks` only as suggestions. Keep only those whose
  references resolve. Skip duplicates and cycles. Keep existing checks
  unchanged (signs, ranges, zero, tolerance overrides).
- Legacy offsets in a saved spec: name the regions and get approval for the
  exact replacement.

## 3. Write (only after the user confirms)

`save` alone is not confirmation. Write only the subset the user confirmed.

1. Get a fresh `workspace_version` from `list_specs` or `list_taxonomy`
   right before writing. Never reuse one from the preview or `get_project`.
2. Create: call `create_spec` with
   - `taxonomy_path` = scope + `/` + new slug (e.g. `app/dashboard/header`);
     the last segment must equal `name`;
   - `visual_spec` = `{spec, semantic_context, regions, attentions}`;
   - each region =
     `{region_id, description, required, bbox (or null), attributes: {texts, colors, appearance}, checks (or [])}`;
   - `spec` = `{description, status: "active"}`;
   - `attentions: []` if none; include `grid` and `alignment_tolerance`;
   - do not send `spec.meta` (the backend fills it);
   - one idempotency key for this create.
3. Update an existing spec:
   - regions: call local MCP `vis_edit_region` once per confirmed region, with
     only the confirmed fields. Never send `regions` to `update_spec`: it
     deletes every region missing from the list;
   - other fields: `update_spec` with the fresh version and only those fields.
4. Read back with `get_spec` (`project_spec_id`). Check that the path is a
   spec and every confirmed field is stored. If something is missing, write
   only that content once more as in step 3, then read back again.
5. Report what was written and any partial failure.

Write errors:

- Tool error → report code and message. Stop. Never retry with a new key.
- Version conflict → refresh, show the new proposal, ask again.
- Timeout only → check `list_specs` at the exact path and `get_spec` any
  result. Retry with the same key only if nothing was created.

Never create folders or save observations as requirements without approval.
