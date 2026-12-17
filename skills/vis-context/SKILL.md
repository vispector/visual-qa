---
name: vis-context
description: Set, show or list the active Vispector project and taxonomy context through the local Vispector MCP. Use when the user runs /vis-context, asks to open or switch to a Vispector project or folder, or asks which project, folders or specs are active.
license: MIT
compatibility: Requires the Vispector local (stdio) and remote MCP servers, configured with a Vispector API key.
---

This skill is instructions, not a tool. Call the MCP tools named below
directly. In OpenCode the names are `vispector-local_vis_set_context` and
`vispector-local_vis_get_context`. Never guess another alias or use a
tool-finder. Do not search the filesystem.

## /vis-context <project-slug>[/taxonomy-prefix] — set context

1. Call `vis_set_context` once with only `{"context":"<path>"}`. Call
   nothing before it. Do not include `/vis-context` in the value.
2. Success → report the result. Stop.
3. Error `PROJECT_NOT_FOUND` → ask: "Create Visual QA project
   `<first path segment>` and set this context?"
   - Yes → call `vis_set_context` again with the same `context` and
     `"create_if_missing": true`. Report the result.
   - No → stop. Change nothing.
4. Any other error → report the code and reason in one sentence. Stop.
5. Tool not available → report an MCP tool availability problem. Never
   say the project is missing.

Never ask for project name, type, settings or idempotency key.

## /vis-context — show current context

Call `vis_get_context` once. Report the result. If it returns
`CONTEXT_NOT_SET`, ask only for the project slug or path.

## /vis-context list [path]

1. Use the active project. A given path applies to this call only.
2. Call `list_specs`. Follow every page.
3. Keep direct child specs only (or the exact spec, if the path is a spec).
4. Call `get_spec` for each.
5. Report for each: name, path, status, description, `semantic_context`,
   `test_notes`, every region with its checks, revision and workspace
   version. Report any read that failed.

## /vis-context show [path]

1. Use the active project. A given path applies to this call only.
2. Call `list_taxonomy` recursively. Follow every page.
3. Print an indented tree of names/slugs, marked folder or spec. Specs are
   leaves. At project root, show the project as the root.
4. Report any incomplete read.

## Notes

- Context lasts for the local MCP process. Never save context or
  credentials to files.
- An empty or missing taxonomy prefix is a valid scope. Setting context
  creates no nodes.
