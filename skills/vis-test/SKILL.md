---
name: vis-test
description: Verify a running UI by replaying its saved steps and inspecting the screenshot with Vispector, or inspect a supplied screenshot, with an optional predicate. Use when the user runs /vis-test or asks for a visual check of a screen against its Vispector spec.
license: MIT
compatibility: Requires the Vispector local (stdio) and remote MCP servers, configured with a Vispector API key. Replay also requires Node.js 18+, bash, curl and Chromium.
---

- A screenshot file is given → do **B. Inspect a screenshot**.
- Otherwise → do **A. Replay and inspect**.

## A. Replay and inspect

### 1. Get the command

Call local MCP `vis_prepare_replay` with `{}`. If the user named another
specification, pass `{"taxonomy_path":"<path>"}`. It returns `command`.

On an error, report its code and message. Stop. For `CHOOSE_SPEC`, ask the
user which specification to test, then call it again with that path.

### 2. Run the command until it says `inspect`

Run `command` exactly as returned, in the app's project folder. Do what the
`NEXT` line says. Repeat until it says `inspect` or `stop`.

| NEXT | Do this |
|---|---|
| `write_file` | Write the file at `FILE`, following the printed instructions. Then run the same `command` again. |
| `ask_user` | Tell the user the `MESSAGE` and wait. After they reply, do what the output says. |
| `inspect` | Go to step 3. |
| `stop` | Report the `MESSAGE`. Stop. |

- Write only the file named by `FILE`. Never edit other files.
- Use only the printed instructions. Do not search the filesystem or read
  source code.
- Do not start the app yourself.

### 3. Inspect

Call local MCP `vis_upload_image` once, with the printed `ARGUMENTS`.

If the transfer is denied for missing authorization, ask: "May I send
`<screenshot path>` to Vispector for inspection?" On yes, call it once more.
If it is denied again, report the denial. Stop.

### 4. Report

See **Report**. Add the `SCRIPT` line from the last output.

## Report

- Verdict: `SUPPORTED` = PASS, `CONTRADICTED` = FAIL,
  `INSUFFICIENT_EVIDENCE` = INCONCLUSIVE
- `inspection_id`, `revision_id`, `workspace_version`
- Screenshot path

Attribute or text notes in the spec do not change the verdict.

## B. Inspect a screenshot

Usage: `/vis-test <image-path> [taxonomy-path] [predicate]`

1. Use the given taxonomy path, or the active scope from `vis_get_context`.
2. Call `vis_get_test_notes` for that scope. List any `test_notes` step
   that the image cannot show.
3. Call `vis_upload_image` once with `mode: "inspect"`, the image path, and
   the taxonomy path if one was given. Never read the image bytes yourself.
   Never pass a predicate to MCP.
4. Report as in **Report**.

Timeouts, auth errors, context errors and job failures are execution errors,
never a visual FAIL. Report the MCP code and message.

### With a predicate

Judge the predicate only on evidence the inspection returned: regions,
attentions, observations and boxes. Ignore authored expectations and check
descriptions.

| Predicate result | test_status | reason |
|---|---|---|
| MATCH | PASS | |
| CONTRADICTED | FAIL | `PREDICATE_NOT_SATISFIED` |
| INSUFFICIENT | INCONCLUSIVE | `PREDICATE_NOT_ESTABLISHED` |

Return the original inspection result unchanged, plus `inspection_status`,
the predicate text, `predicate_status`, `test_status`, evidence references
and reason.
