# Developer notes

## Files and behavior

- `skills/*/SKILL.md` use the portable Agent Skills format supported by Codex, Claude Code, and OpenCode. Keep prompts short and place extended guidance here.
- `runtime/local-server.mjs` implements local stdio MCP, process-local context, image path reading, base64 transfer to remote MCP, and polling using Node built-ins.
- `package.json` provides `vispector-local-mcp`, `vispector-replay` and the lower-level `vispector-ui-env`, `vispector-ui-cache` and `vispector-ui-check` for `npx`. Playwright is pinned exactly because each version needs its own Chromium build.
- `runtime/edit-region.mjs` merges a single region change into the saved region list.
- `runtime/mcp.mjs` implements authenticated Streamable HTTP initialization and remote tool calls. `runtime/upload-image.mjs` remains a compatibility CLI during migration.
- `install.sh` is a shortcut for `npx skills add` plus the Chromium install.
- Skills target small open-weight models. Keep state, hashes, copying and retry limits in `scripts/vispector-replay.mjs`; a skill must not need shell variables or copied values.
- Skills must work exactly as committed: `npx skills` copies each skill folder unchanged, so a skill cannot depend on an install step or on files outside its folder.

The local server accepts PNG, JPEG, and WebP signatures, then relies on Vispector's server-side decoder, MIME match, upload, pixel, and processing checks for full image validation. It stores no image in a temporary file and never logs image bytes, base64, bearer tokens, or backend response bodies. Relative paths resolve against `VISPECTOR_WORKING_DIR` or the server working directory.

## Prompt size

Measured as UTF-8 bytes of the `SKILL.md` prompt file (front matter included): measure with `wc -c skills/*/SKILL.md`. This is a prompt-size record method, not proof of small-model compatibility. No supported 8B-class model evaluation has been performed; record exact model and context settings when available.

Run local checks with `npm ci`, `npm test` and `bash -n install.sh`. `scripts/packaging.test.mjs` checks the skill format and that every pinned package version matches `package.json`. Synthetic checks do not validate public distribution or a live service.

To test unpublished changes, run `npx skills add /path/to/visual-qa --skill '*'` in a scratch project, run `npm ci` in the checkout, and configure the local MCP server with `--package=/path/to/visual-qa`. Replay always runs from the same copy as the MCP server. Public installation must still be checked against the published repository and version tag.

## Release

1. Set the new version in `package.json`, run `npm install --package-lock-only`, and update the pins that `npm test` reports.
2. Merge to `main`, then tag the merge commit `v<version>` right away and push the tag. `npx skills` installs from `main`, and the documentation starts the local server from that tag.
3. Never move a released tag; release a new version instead.

Publishing `@vispector/visual-qa-mcp` to npm is optional. The documentation does not use it.

## MCP contract

The remote server is stateless Streamable HTTP and requires bearer API-key authentication on each request. The local stdio server calls remote `initialize`, `notifications/initialized`, and `tools/call`; it invokes `run_inspect` or `decompose_ui` once with a base64 image payload and idempotency key, then polls `get_inspection`. It reuses the existing contract without an upload endpoint or image reference. Inspect `../vispector/docs/mcp.md` for service-side schemas and admission behavior. Never send natural-language predicates as inspection parameters.
