## Vispector Visual QA

When a rendered UI check is requested, use the installed Vispector skills
and configured local and authenticated remote Vispector MCP connections.
App URL, preflight and sign-in come from the project's `test_setup` and `test_signin` (see below).
Report any missing prerequisite that blocks the check.

1. Use `vis-context` to resolve the intended Vispector project and taxonomy
   path. Use `vis-spec` to read the effective spec when needed.
2. For a running screen, use `vis-test`. It gets one command from local MCP
   `vis_prepare_replay`; run it in the application checkout and follow the
   `NEXT` line it prints.
3. For an existing screenshot, run `vis-test` with its file path and the same
   taxonomy path. The skill uses local MCP `vis_upload_image` to submit the
   image and poll the accepted inspection.
4. Report the screenshot path, inspection ID, pinned revision, workspace
   version, and visual outcome. Report execution errors as such.

Use `vis-impl` when implementing against a saved spec and `vis-image` when
discovering candidate regions from a screenshot. Follow the relevant skill
when the user requests changes to a saved spec.

### Vispector environment

The project's `test_setup` and `test_signin` (edited in the Vispector app's
project settings; `vis-setup show` reports them) describe the app URL, services and
sign-in. `vis-test` compiles them into `$VISPECTOR_DATA_DIR` or, by default, this project's `.vispector-visualqa/`
folder, which is generated and ignored by git. Do not search for these
values. In that folder, write only the files that the replay command names.
