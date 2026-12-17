---
name: vis-setup
description: Show a Vispector project's replay setup, or build and check its local Playwright sign-in script from the project's sign-in instructions. Use when the user runs /vis-setup, asks how a project's app is started or signed in to, or when vis-test needs a sign-in script.
license: MIT
compatibility: Requires the Vispector local (stdio) and remote MCP servers, configured with a Vispector API key. Replay also requires Node.js 18+, bash, curl and Chromium.
---

Usage: `/vis-setup <show|signin> <project-slug>` (for example
`/vis-setup signin vis001`)

- `show`: report the project's setup and sign-in instructions and whether
  their local scripts are up to date.
- `signin`: build the sign-in script if needed and check it against the
  running app.

## 1. Get the command

If the project slug is missing, ask the user: "Which Vispector project
(slug)?" Wait for the answer. Do not guess it.

Call local MCP `vis_prepare_replay` with
`{"mode":"show","project":"<project-slug>"}` or
`{"mode":"signin","project":"<project-slug>"}`. It returns `command`.

On an error, report its code and message. Stop.

## 2. Run the command until it says `done`

Run `command` exactly as returned, in the app's project folder. Do what the
`NEXT` line says. Repeat until it says `done` or `stop`.

| NEXT | Do this |
|---|---|
| `write_file` | Write the file at `FILE`, following the printed instructions. Then run the same `command` again. |
| `ask_user` | Tell the user the `MESSAGE` and wait. After they reply, do what the output says. |
| `done` | Go to step 3. |
| `stop` | Report the `MESSAGE`. Stop. |

- Write only the file named by `FILE`. Never edit other files.
- Use only the printed instructions. Do not search the filesystem or read
  source code.
- Do not start the app yourself.

## 3. Report

Report everything printed after `NEXT: done`. Never say sign-in works unless
the output says so.
