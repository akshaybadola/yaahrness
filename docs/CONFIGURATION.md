# Configuration, logging and state

Reference moved from the README. For setup by task see `docs/CONFIG_GUIDE.md`; every option with help text is in `harness.config.example.yaml`.

## The config file
One file holds everything: `harness.config.yaml` (mode 0600: it holds API keys; the server tightens it at start).
`harness.config.example.yaml` lists every option with its help, default and shell variable; copy what you need.
`pluginDirs` (extra plugin folders), `plugins.enabled`, `plugins.config.<id>` (each plugin's settings; llm's
endpoints and keys are `plugins.config.llm.providers.<azure|openai|gemini|anthropic>`; more under `plugins.config.llm.instances`), `server` (`port`, `host`,
`allowedHosts`), `log`, and `env:` (variables exported to the kernel's environment, e.g. a process plugin's cloud
credentials). A shell variable overrides the option it names (`SANDBOX_MEMORY=8g npm start`); an empty one counts as
unset. Coming from an older harness: `npm run config:migrate` (`-- --dry-run` first) moves `harness-data/harness.env`,
`harness-data/sandbox.env` and `harness.config.json` (still read, deprecated) into the YAML. As JSON, e.g.
```json
{ "plugins": { "enabled": ["llm", "agent-loop", "approvals", "sandbox-egress", "sandbox-podman", "code-exec", "sandbox-files", "sandbox-git", "ui-web"],
               "config": { "sandbox-podman": { "mountRoots": [{ "name": "data", "path": "/mnt/data" }] },
                           "sandbox-git":    { "roots":      [{ "name": "src",  "path": "~/src" }] } } } }
```
Where plugins run (read-only in Settings → Plugins; edit the file): `plugins.trusted` (folders whose plugins run
in-process with full kernel privileges; default `["plugins"]`, the harness's own), `plugins.runtime.<id>`
(`"inproc"` or `"host:<group>"`, overrides `trusted`), `plugins.confine` (bwrap for process plugins and plugin hosts: `mode`
`auto`/`bwrap`/`none`, `ro`, per-plugin `plugins`, `python` (mount a Python plugin's import folders, default on); `docs/SECURITY.md`). Node plugins outside the trusted folders run in
their own plugin host; process plugins run as their own process.
Shell only: `HARNESS_HOME` (data folder), `HARNESS_CONFIG` (the config file), `HARNESS_PLUGINS=a,b,c` (overrides
`enabled`), `HARNESS_SOCKET` (or `node kernel/serve.ts --socket <path>`: a 0600 unix socket instead of TCP, for a
supervisor; with `managed: true` in the config a kernel serves one user behind it: `docs/MANAGED_MODE.md`). Overrides: `PORT`/`HOST`/`ALLOWED_HOSTS` (`server.*`), `SANDBOX_*` (see `plugins/sandbox-podman/README.md`),
`SANDBOX_EGRESS_*` (see `plugins/sandbox-egress/README.md`), `AZURE_*`/`OPENAI_*`/`GEMINI_*`/`ANTHROPIC_*` (see `plugins/llm/README.md`).

## Plugins, capabilities and logs

UIs (web, Emacs) can post plugin-declared events with `POST /api/sessions/:id/events`. Process plugins with capability `llm` call models through the kernel (`llm.complete`, logged as `llm_call`).
Every plugin declares its **capabilities** (events, sessions, tools, secrets, hosts, …); the kernel checks each `k` call
against them and reports use per plugin (`GET /api/plugins/:id/capabilities`). Where a plugin runs is the operator's
explicit choice: Node plugins in-process (`inproc`, the default for this repo's `plugins/`) or in a separate plugin host
process (`host:<group>`, the default elsewhere: only declared secrets, Node permission model, egress proxy); process plugins
(any language; `sdk/python/harness_plugin.py`) get the same limits. `npm run bundle` lints Node plugins for undeclared
system access and bundles the in-process ones (`node dist-server/harness.mjs`; rebuild after moving the checkout).
**Logs:** levelled lines from the kernel and every plugin (hosted and process plugins included) go to stdout
(`log.console`: `"stdout"`, `"stderr"` or `false`), `harness-data/logs/harness.log` and
`GET /api/logs?level=warn&scope=llm`. `error`: something configured failed (a plugin that did not load, a broken
manifest, an enabled plugin that does not exist); `warn`: works, but not as configured, or something was skipped or
refused (a folder in a plugin dir without plugin.json, an unapproved mount, an egress refusal); `info`: start-up
summary, each plugin loaded, config changes, runs. `HARNESS_LOG_LEVEL=debug npm start` (or kernel
config `log.level`) adds per-request detail; errors carry their full cause chain and a hint (`kernel/errors.js`).
Every setting the harness reads (kernel, server and plugins, API keys included) is an option with one place in
`harness.config.yaml` and a shell variable that overrides it (`PORT`, `HOST`, `ALLOWED_HOSTS`, `HARNESS_*`,
`SANDBOX_*`, `SANDBOX_EGRESS_*`, the LLM provider variables): built-in default < config file < shell. They are listed
with help text under Settings and in `harness.config.example.yaml`; `npm run sandbox:build` reads them too
(`npm run config:get NAME`). Not every option has a shell variable; Settings shows under each option where the file
holds it and its variable, if any. Kernel ones are declared in `kernel/settings.ts` (`KERNEL_ENV`,
`KERNEL_FILE_OPTIONS`), plugin ones in each `plugin.json` (`settings.fields`, with `env` for a shell variable;
`settings.env` only for variables a process must find in its environment). `tests/options-coverage.test.mjs` checks
that every option is in the example file and shown exactly once in Settings.
Every debug line (start-up, plugin discovery and loading, each plugin's config and effective config, registrations,
host/process spawns, podman commands, net proxy, policy decisions) always goes to `harness-data/logs/kernel.log`
only, whatever the normal level (`log.kernelLevel` / `HARNESS_KERNEL_LOG_LEVEL`, `log.kernelFile: false` to turn it
off). Secret-looking config keys are masked.

## State on disk

State lives in `harness-data/` (`HARNESS_HOME`): `sessions/*.jsonl` (the log — the only durable state), `sessions/archive/*.jsonl` (archived chats: not loaded or listed; restore from the sidebar's Archived section or move the file back while the kernel is stopped), `blobs/`, `workspaces/`, `plugins/<id>/`, `api-token` (0600; delete it and restart to sign every browser out).
Deleting a chat deletes its log and workspace; archiving keeps both (the container is stopped).
Old browser-stored chats are offered for import on first load.

## Code style
One statement per line, braces on every `if`/`for`/`while`, a doc comment on every named function and a header comment with an `Example:` in every module. `npm run format` applies prettier (JavaScript and TypeScript) and black (Python); `npm run lint:style` checks all of it (formatting, comments, one statement per line; TypeScript files after `tests/ts-erase.mjs` blanks their types, keeping lines and columns).
