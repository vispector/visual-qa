# Skill usage

## Invoke a skill

The skill IDs are `vis-context`, `vis-setup`, `vis-image`, `vis-spec`, `vis-test`, and `vis-impl`. Use the client-native invocation:

- **Codex:** type the skill as a slash command, such as `/vis-context acme/settings`.
- **Claude Code:** type the same slash command, such as `/vis-context acme/settings`, or let Claude select it from the description.
- **OpenCode:** ask the agent to load/use the named skill, for example, “Use the `vis-context` skill to open `acme/settings`.” OpenCode loads skills with its native `skill` tool; it does not treat skill metadata as slash-command definitions.

When one skill refers to another (for example, implementation verification needs screenshot testing), ask the agent to invoke/load that skill using the current client's mechanism. Slash-command examples below describe the skill ID and are directly invocable in clients that support skill slash commands.

## Context and discovery

Use `/vis-context <project-slug>[/taxonomy-prefix]` to set process-local context, or `/vis-context` to reuse it. Existing projects are selected immediately. If the project is missing or inaccessible, the skill asks before creating a Visual QA project named with the project slug; creation requires a second `vis_set_context` call with `create_if_missing: true`. Root and missing taxonomy prefixes are valid logical scopes; selection does not create taxonomy nodes. Listing specs in an empty prefix returns an empty list. Context is shared only by clients connected to the same local server process and is cleared when it exits.

Use `/vis-context list [taxonomy-path]` to list specs at the current context's next level. With a folder context, this returns only specs directly inside that folder; deeper descendant specs are excluded. With a spec path, it returns only that spec. Without a path, it uses the active context. The command paginates `list_specs`, then reads each selected spec with `get_spec` to show its metadata, screen-level assertion (`semantic_context`), optional setup steps (`test_notes`), regions, and region checks.

Use `/vis-context show [taxonomy-path]` for a compact tree of the entire context subtree, including folders and specs at every depth. It recursively paginates `list_taxonomy` and prints only node names/slugs and whether each is a folder or spec; it does not load or display spec details. A spec path shows only that spec leaf.

`/vis-image <image-path> [all|"<query>"] [as <spec-name>] [grid <pixels>] [tolerance <cells>] [save]` runs local `vis_upload_image` in discovery mode. The local server reads the path, sends base64 to authenticated remote `decompose_ui`, and polls the real inspection ID. `all` discovers broadly; a query guides semantic discovery without becoming an assertion. `as` requests a named-spec preview. If no match exists, show the proposed full target `<selected scope>/<spec slug>`. Optional `grid` and `tolerance` map to `grid` and `alignment_tolerance` on `vis_upload_image`. Defaults are a 20 px grid and 1 cell of tolerance. Use the target spec’s effective settings when discovering changes to an existing spec. Preserve existing assertions. A new spec can leave `semantic_context` empty unless the user explicitly supplies an assertion. Without `save`, nothing is written. With `save`, present the complete proposal, obtain explicit confirmation of that proposal, re-read versions before writes, preserve undetected specs/regions/assertions, and apply only the approved subset. For a create, `create_spec.taxonomy_path` is the full destination including the new spec slug, not just the selected context: context `app/dashboard` and slug `header` resolve to `app/dashboard/header`, and the final slug must equal the `name` argument. Send the full Visual QA document in `visual_spec`; the backend applies canonical `spec.meta` from the project template, including its parameter declarations required by the UI rules editor. Read back the result to confirm the taxonomy entry is a spec and the saved regions match the proposal.

## Specifications

Examples:

- `/vis-spec subscription show`
- `/vis-spec subscription add billing-panel "Shows plan and renewal date"`
- `/vis-spec subscription update billing-panel "Shows current plan and renewal date"`
- `/vis-spec subscription remove billing-panel`
- `/vis-spec subscription assert "Plan and renewal date are aligned"`

`add`, `update` and `remove` use local MCP `vis_edit_region`. It reads the current spec, changes the one named region, sends all the others back unchanged and reports the region `before` and `after`. Vispector's `update_spec` replaces the whole region list, so never send it a partial `regions` list. `texts` and `appearance` replace their lists; `colors` merges by role; `add_checks` appends and `remove_checks` removes by number. The tool refuses to remove a region that another region or an attention uses (`REGION_IN_USE`), and saves nothing on a version conflict (`SAVE_CONFLICT`).

`assert` sets the optional screen-level assertion stored as `semantic_context`; region-specific requirements belong in region checks. A spec path is built from parent path plus slug. Read before writing, use the current workspace version, and resolve conflicts by rereading.

## Test and implementation

`vis-test /path/to/screenshot.png [taxonomy-path] ["predicate"]` invokes local `vis_upload_image` in inspect mode once against the revision pinned for that job. Preserve its `revision_id` and `workspace_version` as provenance. The original Visual QA outcome remains intact; an optional predicate is evaluated against returned observed evidence after inspection. The compatibility CLI `runtime/upload-image.mjs` remains during migration, but updated skills do not invoke it. Poll timeout and interval can be set with `VISPECTOR_POLL_TIMEOUT_MS` and `VISPECTOR_POLL_INTERVAL_MS`; polling never resubmits an accepted job.

`vis-impl [region-id]` follows saved effective specifications, captures a screenshot, runs ordinary `vis-test`, and permits one targeted correction and one retest. A predicate result does not authorize changing the saved requirement.

Use `/vis-spec <spec-slug> test-notes "<setup steps>"` to save how to reach a spec’s UI state. `vis_prepare_replay` reads these notes before capture.

## On-demand Playwright checks

The agent never copies notes, hashes or credentials. It makes one MCP call
and then repeats one shell command:

1. Local MCP `vis_prepare_replay` reads the spec's `test_notes` and the
   project's `test_setup` and `test_signin` from Vispector, writes them to a
   private job file in the system temp folder, and returns `command`.
2. The agent runs `command` in the app folder. It prints a `NEXT` line:

| NEXT | Meaning |
|---|---|
| `write_file` | Write the named file (`setup.json`, `signin-steps.js` or `actions.mjs`), then run the same command again |
| `ask_user` | The app is not running, or Chromium is not installed |
| `inspect` | The screenshot is ready; the arguments for `vis_upload_image` are printed |
| `done` | `signin` or `show` finished |
| `stop` | Report the message |

`vis_prepare_replay` takes `mode`: `test` (default; active context or
`taxonomy_path`), `signin` or `show` (both take `project`). Its own errors
include `NO_TEST_NOTES`, `NO_TEST_SETUP`, `NO_TEST_SIGNIN` and `CHOOSE_SPEC`
(a folder with several specs that have notes).

Drafts are written to `<data dir>/work/` and moved away once used. A file that
fails is returned once with its error for repair; a second failure stops the
run. Scripts are cached and reused until their instructions change.
`setup.json` supports HTTP checks only; publish a custom `--preflight` with
`vispector-ui-env` for anything else. If a wrong app URL was saved, delete
`<data dir>/config.json` and run again.

The sections below describe the lower-level commands that
`vispector-replay` uses. To run them by hand, define:

```sh
vispector() { npx -y --package='github:vispector/visual-qa#semver:^0.3' "$@"; }
```

Install Chromium once with `vispector vispector-ui-check --install-browser`.

### App environment

Each Vispector project stores two Markdown properties, edited with
`update_project` or the project settings in the Vispector app. They are
authoritative for replay. `/vis-setup show <project-slug>` reports them and their local
state; `/vis-setup signin <project-slug>` builds `signin.mjs` when it is missing or its hash
no longer matches Vispector's:

| Property | Content |
|---|---|
| `test_setup` | App URL, start command, services to check before replay |
| `test_signin` | Sign-in steps; secrets named as environment variables, never stored |

Vispector stores `test_setup_sha256` and `test_signin_sha256` when the text
is saved; a null hash means no instructions. `vis_get_test_notes` returns
the texts and hashes with the spec notes. Local files in the data folder
(`$VISPECTOR_DATA_DIR`, default `.vispector-visualqa/` in the project root;
ignored by git) carry the hash they were built from: `config.json` and an
optional `preflight.sh` from `test_setup`, and `signin.mjs` from
`test_signin`. `signin.mjs` is the ready-made
`vispector-signin-template.mjs` with `export const instructionsSha256` and
an agent-written navigation block that defines only `signedIn()` and
`steps()`.

```sh
vispector vispector-ui-env --setup-sha256 HASH [--signin-sha256 HASH]
```

prints one JSON line. `compile` lists what to build (`setup`, `signin`)
after removing files with another hash; publish by repeating the command
with `--app-url URL [--start-command CMD] [--preflight FILE]` and/or
`--signin-steps FILE`. `--signin-only` handles only `signin.mjs`;
`--status` reports file states without changing anything. `ready` returns
`dataDir`, `projectRoot`, `appUrl`, `signinModule`, `startCommand` and
`cacheDir`, after the preflight (or a probe of `appUrl`) succeeds.
`not-ready` includes the preflight `output`. `vispector-ui-check
--signin-sha256 HASH` refuses a `signin.mjs` built from other instructions;
`vispector-ui-check --signin-only --app-url URL --signin-module FILE
--signin-sha256 HASH` runs only the sign-in against the live app and saves a
screenshot of where it ends (`vis-setup signin` always runs this check).

### Prepare and cache the check

Read the spec with authenticated Vispector MCP `get_spec` against the same
server used for inspection. Set `CONTEXT_PATH` to the full inspection path
(`project-slug/node-path`) and `REVISION` to `workspace_version`.

The spec's `test_notes` are the only source of the setup steps. Write them
verbatim to a temporary file and pass it as `--test-notes`. Never write,
reword or store notes anywhere else. If the spec has no notes, stop and save
them with `vis-spec` first.

```sh
vispector vispector-ui-cache --data-dir "$DATA_DIR" \
  --project-id "$PROJECT_ID" --context-path "$CONTEXT_PATH" \
  --revision "$REVISION" --test-notes "$TEST_NOTES"
```

The cache lives in `<data dir>/cache/`. The data dir is `--data-dir`, else
`$VISPECTOR_DATA_DIR` (absolute), else `.vispector-visualqa/` in the project
root: the nearest folder up from the current directory that has
`.vispector-visualqa/`, else `.git`, else the current directory. A legacy
`.vispector-ui-check-cache/` in the project root is removed.

The cache stores only `actions.mjs`. Its first line is
`// vispector-test-notes-sha256: <hash>`, the hash of the notes it was
compiled from (line endings and surrounding whitespace are ignored). That hash
alone decides validity; `--revision` is only recorded.

- `hit`: hash matches. Use the returned `targetPath` and `actionsModule`.
- `stale`: hash differs, or the script is legacy. The lookup has already
  deleted the script. Compile and publish a new one.
- `miss`: no script. Compile and publish one.

Compile the notes into a standalone ESM module (no imports: it is copied into
the cache) using the app's real controls, and end with an observable wait:

```js
export async function runActions({ page, context, appUrl, targetUrl }) {
  await page.getByRole('button', { name: 'Open settings' }).click()
  await page.getByRole('heading', { name: 'Settings' }).waitFor({ state: 'visible' })
}
```

Publish by adding `--target-path <route> --actions-module <file>` to the
lookup command, then use the returned `actionsModule`. A `hit` ignores new
sources unless `--refresh` is given. Keep credentials and session data out of
notes, actions and run artifacts.

### Run and review

Use the route and actions path from the cache output:

```sh
vispector vispector-ui-check \
  --capture-only \
  --app-url http://localhost:5173 \
  --target-path "$TARGET_PATH" \
  --context-path "$CONTEXT_PATH" \
  --test-notes "$TEST_NOTES" \
  --actions-module "$ACTIONS_MODULE"
```

The runner refuses an actions module that does not start with the notes hash
line matching `--test-notes`, so only a script published by the cache from the
current notes can run.

For protected screens add `--signin-module "$SIGNIN_MODULE"` (from `vispector-ui-env`). Its
`async function signIn({ page, context, appUrl, targetUrl })` export establishes
and verifies the session. Vispector uses
[`scripts/feednow-signin.mjs`](../../vispector-app/scripts/feednow-signin.mjs)
from the Vispector app checkout. The runner starts a fresh Chromium context,
calls sign-in if supplied, opens the starting URL, and invokes
`runActions({ page, context, appUrl, targetUrl })` in the same context.
Both URL arguments are URL objects. The target resolves against the app URL
and must share its origin. File paths resolve from the calling checkout.
Use local modules you have written or reviewed.

With `--capture-only`, the runner saves the PNG and notes locally. It needs no
Vispector API key and makes no inspection request. Use `vis-test` to submit the
saved path through local Vispector MCP when the transfer is authorized. If a
transfer is denied, keep the local screenshot and report the blocker.

For an explicitly authorized combined CLI run, omit `--capture-only` and
provide `VISPECTOR_API_KEY` through the process environment.

Both commands accept `--server-url` to override `VISPECTOR_API_URL`. The
default is `http://127.0.0.1:8080`. Use the same server for spec retrieval,
cache, and inspection. The runner saves a full-page PNG and the input Markdown
together under a new directory within `$TMPDIR/vispector-ui-check/`, or
within `--output-dir` if supplied. It prints the screenshot path, inspection ID,
and terminal report. Inspect both the image and the report, including visual
findings in completed jobs. Setup, sign-in, actions, capture, and inspection
errors identify the failing stage. Submission follows successful capture,
and the PNG stays available after an inspection failure or timeout. Adjust
the inspection wait with `VISPECTOR_POLL_INTERVAL_MS` and
`VISPECTOR_INSPECTION_TIMEOUT_MS` if needed.
