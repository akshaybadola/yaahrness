# Harness: Plan

Dec 4, 2026 · Joe

What is planned, in rough order, and what is still undecided. `DESIGN.md` describes what exists (and
its changelog records what was done); `docs/SECURITY.md` lists the security gaps in detail. When an
item ships, delete it here and add a changelog row there.

Estimates give two numbers: agent time to write it (with tests and docs), and your time to review
and try it.

## Next

### Composer: slash commands and an editor
- [ ] `ui.command` contribution: `{name, aliases?, args?, help?, module}`; the module exports
      `run({argv, api, ui})` and optionally `complete({argv, api})` → `[{value, help?, keepOpen?}]`.
      Built-in names win a clash, plugin ones stay reachable as `/plugin:name`.
- [ ] Composer on CodeMirror 6: markdown with highlighted fenced code, Shift-Enter, paste and drop
      ported from the textarea; the same autocomplete drives the `/` popup (and later `@path`).
- [ ] Built-ins on existing routes and events: `/help`, `/fork`, `/compact [k]`, `/clear`,
      `/model x`, `/tools ask|auto|off`, `/plugins`, `/upload` (file picker), `/paste`,
      `/title`, `/archive`, `/export`, `/cost`, `/context`, `/retry`, `/undo`, `/steer <msg>`.
- [ ] `/attach <path>`: the composer side of `fs-attach` (blob attachments on a `user` event,
      `ui.pickFiles`, `composer.attach({files})`). The backend and `web/attach.js` exist.
- [ ] `/pause` / `/resume`: a new `agent-loop.pause` event that stops after the current tool call
      and can continue later (unlike Stop).
- [ ] Plugin commands: `/sh` (sandbox-console), `/py` (jupyter), `/git`, `/approve` / `/deny`,
      `/files`, `/open`, `/egress allow|deny`, `/paper`, `/cite`, `/trace`, `/alias`.

Estimate: about 1 h agent; review plus a browser check.

### Setup
- [ ] `npm run setup` also runs `npm install` in every plugin folder of `pluginDirs` that has its
      own `package.json` (discovery's pdf.js vendor files were missing after a fresh unzip).

Estimate: about 10 min agent.

## Pinned

### Confinement usability
Running everything under bwrap works, but a missing mount fails with errors that do not mention
the sandbox (an editable install outside the mounts showed up as "trainer_client not found,
trainer plugin not configured").
- [ ] Show what a plugin's sandbox contains in its plugin card: read-only and read-write mounts,
      network on or off, pending requests, and where each mount comes from.
- [ ] Mount a Python plugin's import folders automatically: probe the plugin's own interpreter
      (unconfined, once) for `sys.path` and setuptools editable finders, mount the existing folders
      read-only (same refusal rules), report them as source `interpreter`; switch
      `plugins.confine.python: false`. Decide first: this exposes the source of every package in
      that environment to the plugin, read-only.
- [ ] Plugins report import errors as such: trainer (and discovery) catch `ImportError` apart from
      config errors and say which interpreter, where the module resolves, and that it is not
      mounted.

Estimate: about 45 min agent for all three; a check on your machine.

## Later

### Plugins in other repos
- [ ] jupyter: notebook pane redesign. CodeMirror cells (shared with the composer through a
      `ui.editor` host API), outputs rendered (markdown, HTML tables sandboxed, ANSI colours,
      collapsed long output), an `In [n]` gutter, a stylesheet on the app's CSS variables (dark
      mode), and keyed in-place updates instead of a full redraw per poll (flicker, lost focus and
      scroll). About 1–1.5 h agent, after the composer editor.
- [ ] discovery: `latex_of` logs why it fell back to the PDF and does not memoize errors (proxy
      refusals, unapproved `cacheDir`, s2cache down, rate limits); same review for
      `discovery_resolve_citations` and `discovery_extract`.
- [ ] discovery: check that `arxiv.org/src/<id>` does not redirect to a host outside
      `capabilities.net` (otherwise add it).

### Security (details in `docs/SECURITY.md`, Open gaps)
- [ ] Scoped UI API and plugin-scoped tokens: a plugin's browser modules reach only its own routes
      and an allowlist. Until then any UI module can call every token route, including approving
      its own plugin's folder requests.
- [ ] Runtime folder requests: `fs.request` with an approval card, or a kernel file broker
      (approved and logged per access, no mount, no restart).
- [ ] Egress proxy over a Unix socket bound into the sandbox, then `--unshare-net` for every
      confined plugin (today plugins with `net` share the host network).
- [ ] seccomp filter and cgroup limits for confined plugins (`systemd-run --user --scope` around
      bwrap).
- [ ] Plugin hosts under bwrap (Node `--permission` alone is not a boundary).
- [ ] Confinement backends for macOS (Seatbelt, `sandbox-exec`) and Windows (WSL2 or AppContainer).
- [ ] `capabilities.undeclared: "deny"` by default once every plugin declares its capabilities.
- [ ] Optional authentication for reads and `/hello` when the kernel is not on a single-user
      machine.

### Plugin runtimes
- [ ] Python helper: ordered output callbacks for `sandbox.spawn` (callbacks run in a thread
      each today), so process plugins can hold a sandbox process as easily as Node ones.
- [ ] Move the rest of the trusted plugins that do not need the kernel's privileges into plugin
      hosts (sandbox-console can go now; check code-exec, sandbox-files, trajectory, notify).

### Carried over
- [ ] `maxSteps` per session (the other session settings are done).
- [ ] `sandbox-git` roots apply live (needs the root list moved from the `repo_import` description
      into a context block); env-file changes still need a kernel restart.
- [ ] Verify Claude and other non-Azure providers against the real APIs.
- [ ] Verify telegram and gmail against the real APIs (tested against fake servers only); optional
      Gmail inbound polling.
- [ ] Optional: a pattern allowlist for `bash` (for example `pytest *`), since grants match whole
      tools.
- [ ] Style enforcement: deferred; `tests/style.test` stays outside `npm test` until then (it
      currently reports about 19 missing doc comments and black formatting in older files).
- [ ] Browser e2e (`tests/e2e/run-ui.sh`) stops after the first scenario: the second `Send` click
      finds a hidden button. Pre-existing; the approval-card scenario passes on its own
      (`E2E_ONLY=always_allow`).

## Open questions

- [ ] Whether raw model thinking should be logged.
- [ ] Default egress allowlist beyond pypi.org, files.pythonhosted.org and registry.npmjs.org (for
      example huggingface.co).
- [ ] Notification channel to enable by default: Telegram, email or both (`notify` takes a sender;
      the channels live in the messaging repo).
- [ ] Automatic interpreter mounts for Python plugins (Pinned above): convenience against exposing
      the environment's package sources.
