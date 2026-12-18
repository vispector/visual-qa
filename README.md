# Vispector Visual QA skills

This repository distributes six Agent Skills (`SKILL.md`) plus a local stdio MCP server: project context, replay setup, image discovery and specification proposals, Visual QA specification management, screenshot testing, and implementation verification. The local server reads image paths and sends base64 directly to the authenticated remote Vispector MCP using the configured bearer API key; image bytes never enter model context. Vispector remains responsible for authorization, revision selection, inspection execution, and billing.

## Workflow

Copy [AGENTS_VISPECTOR.md](AGENTS_VISPECTOR.md) into your app's `AGENTS.md`
to give coding agents the Vispector workflow alongside your app's own instructions.

Configure local and remote MCP access, install the skills, establish context with `vis-context`, use `vis-context show` or `vis-context list`, check the app environment and compile sign-in with `vis-setup show <project-slug>` and `vis-setup signin <project-slug>` (from the project's `test_setup` and `test_signin` in Vispector), then use `vis-image`, `vis-spec`, `vis-test`, and `vis-impl` as needed. Discovery only proposes candidates. Saving a specification requires explicit confirmation of the presented proposal. Predicate evaluation happens after inspection against returned observations; it does not trigger a second inspection.

The local server executable is `vispector-local-mcp`. To start it directly:

```sh
npx -y --package='github:vispector/visual-qa#semver:^0.3' vispector-local-mcp
```

MCP clients should use the same command and pass `VISPECTOR_API_KEY` and `VISPECTOR_WORKING_DIR` in the server environment (`VISPECTOR_MCP_URL` only to override the default endpoint).

### Updating

The `#semver:^0.3` pin installs the newest `v0.3.x` release tag, never an untagged `main` commit; a 0.4 release is opt-in by changing the pin. `npx` caches the install, so a new release reaches you only after clearing that cache: `npx clear-npx-cache`, then restart your agent client.

## Requirements and installation

Requirements: an agent client that supports the Agent Skills `SKILL.md` format and local stdio plus authenticated remote MCP, Node.js 18 or newer with npm, and a Vispector API key with MCP permissions. The `npx skills` installer itself needs Node.js 22.20 or newer and Git. The client starts the local server with `npx`; its first launch downloads the newest matching release tag of this repository and its dependencies, which needs Git. Set `VISPECTOR_API_KEY` in the local server's environment. The endpoint defaults to `https://vapi.feednow.io/mcp/`; set `VISPECTOR_MCP_URL` only to override it (for example a local or staging host). This is the same bearer credential used for remote MCP access. Set `VISPECTOR_WORKING_DIR` to the base directory for relative image paths, or use the MCP client's working directory. Never put the token in this repository, a skill, or a model-visible configuration file.

Install all six skills into the current project, or add `-g` to install them for your user account:

```sh
npx skills add vispector/visual-qa --skill '*'
```

Add `-a <agent>` to choose agents, for example `-a claude-code -a codex -a opencode`. Install all six together: `vis-impl` uses `vis-test`, and `vis-test` uses `vis-setup`.

Install Chromium once for UI replay:

```sh
npx -y --package='github:vispector/visual-qa#semver:^0.3' vispector-ui-check --install-browser
```

Then configure the local and remote MCP servers as described in [setup and authentication](docs/setup.md). `npx skills` copies skill files only; it does not configure MCP servers or API keys.

Update with `npx skills update`. Remove with `npx skills remove vis-context vis-image vis-impl vis-setup vis-spec vis-test`. Add `-g` to either command for a user-wide install.

To install unpublished changes from a local checkout, run `bash install.sh --source .` there. See [developer notes](docs/development.md).

Installed with the earlier `install.sh`? Delete the old `vis-*` and `vispector-visual-qa-runtime` folders from your agent's skills directory before installing.

Read [setup and authentication](docs/setup.md), [skill usage](docs/usage.md), [behavior and errors](docs/limitations.md), and [developer notes](docs/development.md) before production use.

## Supported capabilities

The authenticated MCP endpoint supports async `decompose_ui`, `run_inspect`, and `get_inspection`; context and spec operations use the organization-scoped management tools. Visual QA specifications support a screen-level assertion through `semantic_context`, region and attention checks, and taxonomy-scoped inspection. Workbench links are available for projects and specifications when the Workbench base URL is configured; taxonomy folders do not have a direct Workbench route.

## License

[MIT](LICENSE)
