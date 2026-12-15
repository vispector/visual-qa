---
name: vis-impl
description: Implement or fix a UI so that it meets its saved Vispector Visual QA specification, then verify it with vis-test. Use when the user runs /vis-impl or asks to build, change or fix a screen to match its Vispector spec.
license: MIT
compatibility: Requires the Vispector local (stdio) and remote MCP servers, configured with a Vispector API key. Uses the vis-test skill.
---

Do the work yourself with the current model. Do not hand it to another
model. Read only the files you will change and the files they import. Do
not scan the repository.

## 1. Set context

- Target path given and different from the active context → call
  `vis_set_context` once with it, then `vis_get_context` once to check.
- Otherwise → call `vis_get_context` once.
- Never call `vis_set_context` again to recover from a failed read.

## 2. Read the spec (required before any code change)

1. Call remote MCP `list_specs`. Follow pages until you find the exact spec
   at the target path. A path can be the spec itself, not its folder.
2. Call `get_spec` for it.
3. Check that project and full path match the target.
4. Keep all of it: `semantic_context`, `test_notes`, every region and check,
   every attention, revision and workspace version.

Stop and report if:

- the spec is not found after all pages (give the exact path searched);
- `list_specs` or `get_spec` errors (give code and message once).

Never use a tree label, `get_context_desc`, a screenshot, memory or an
earlier PASS instead of `get_spec`. Never ask the user to paste the spec.

## 3. Change the code

1. Open the component for the spec's screen and its direct imports.
2. Make the smallest complete change that meets the spec.
3. Do not add, drop or reinterpret requirements to make a check pass.
   `get_context_desc` may add detail but never replaces the spec.

## 4. Verify

1. Run `vis-test` workflow A (replay). No image, no predicate.
2. Visual FAIL → make one targeted fix, run `vis-test` once more. Stop after
   the second run.
3. App will not run or no screenshot → say the change is unverified.

## 5. Report

- Spec path and revision you read
- Inspection result
- Visual failures, kept separate from infrastructure errors and
  insufficient evidence
- Any remaining blocker

Never build or keep a defect to satisfy a negative predicate.
