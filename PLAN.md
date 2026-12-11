# Harness: Plan

Dec 4, 2026 · Joe

What is planned, in rough order, and what is still undecided. `DESIGN.md` describes what exists (and
its changelog records what was done); `docs/SECURITY.md` lists the security gaps in detail. When an
item ships, delete it here and add a changelog row there.

Estimates give two numbers: agent time to write it (with tests and docs), and your time to review
and try it.

## Next

### Multi-user (phases 1–6)
- [ ] A login gateway with one kernel per user: `docs/MULTIUSER.md` (decisions, design, phases).
      Phases 1–5 built (managed mode, the socket, slots, the gateway core, generated configs with
      tenancy, slot caps, egress ports, systemd-run limits, shares of llama.cpp and s2cache with
      tokens, allowlists, quotas and persisted meters, named llm providers with native Anthropic, users' own keys, OpenAI-compatible
      endpoints and s2cache through the gateway's endpoint share, with the My keys / endpoints /
      s2cache pages as cards and editors). Phase 4 (llama share, generated configs, quota limit) was run live; phase 5 is not yet (an own endpoint on a public https URL, own s2cache). Phase 6: TLS as a reverse proxy is built (trustedProxies, listen check, headers, deploy/caddy; not yet run with a real Caddy and DNS provider); plugin hosts under bwrap, a lockout that survives restarts and backups (`gateway backup`, `restore --check`, `restore --dir`) are built; next the docs for the changed assumption, then the egress proxy.

### Multi-user: next round (decided to think about after the mode/placement work)
Possible tightenings for `mode: prod` (today prod only means "where the data lives"):
- [ ] `systemd: auto` acts as `required`: a kernel never runs without its profile's limits.
- [ ] `confine.require` below `strict` is refused for every kernel the gateway starts.
- [ ] A secret in a profile's `config:` (the loud warning today) becomes a refusal; the operator
      shares a key through a metered provider share instead (`shares.provider`, or operator-owned
      targets in the endpoint share).
- [ ] `nodev` and `nosuid` missing on the gateway folder's mount: warning, later refusal. `noexec`
      only on a gateway-only mount (podman's layers need exec).
- [ ] Podman's graphroot, the gateway folder and `meters/` on one filesystem each, with a size
      limit; `gateway doctor` reports the mount options, quota state and where podman stores things.
- [ ] Per-user disk limits: XFS/ext4 project quotas on `users/<name>/`, podman `--storage-opt size=`
      and volume `size=` from a profile `diskMax`; the gateway assigns the project id at `user add`.
- [ ] A sealed run: refuse `publicOrigin` over http, `trustedProxies` empty behind a proxy,
      `hstsSeconds` 0, `plugins.trusted` other than the harness's own `plugins/`.
- [x] `workspace: bind` for sandboxes: the generated config sets `baseDir` under the user's
      `data/sandbox`, a profile may not set it, managed mode refuses one outside `data/`.
- [ ] Prod refuses a gateway folder on a filesystem shared with `/home` when `/home` is its own mount
      (same device, not just a bind mount).
- [ ] A strip on the sign-in and `/me` pages: "this server runs in debug mode".
- [ ] Prod refuses to start when `gateway.yaml`, `profiles.yaml` or `users.json` are group or world
      readable (today they are written 0600 and not checked on read).
Also planned, not yet built:
- [ ] Each user's kernel under bwrap (own folder only, `--tmpfs` over `users/`, rootless podman needs
      the user namespace so no `--disable-userns` there; expect breakage to sort out). With it:
      sandbox-podman refuses containers whose `chatsbx.user` label is not its own tenant.
- [x] A kernel stop removes the user's sandbox containers: one `podman rm -f` with a deadline under
      the stop grace, and a gateway-side sweep by label when the kernel exits (before slots are freed
      and before a backup hold returns).
- [x] `plugin.json` `"network": "host"`: such a plugin cannot be `tenancy: "user"` (refused in a
      profile unless it is one of the harness's own plugins, as sandbox-egress is; fine on a
      single-user harness); the egress proxy over a bound Unix socket with
      `--unshare-net` for every other confined plugin and host (finding K).
- [ ] If a plugin cannot work through proxy variables: a transparent proxy in the plugin's own network
      namespace (pasta, nft redirect, the TLS SNI checked against the allowlist), like the sandbox's.

### Scheduler follow-ups
- [ ] Warn when a `tool` job is created and the tool's plugin has folder requests nobody has
      approved (needs a way for a plugin to read pending access requests; today the job fails at run
      time with the plugin's own error).
- [ ] Persist agent-loop's inject queue (a scheduled prompt queued behind a busy run is lost if the
      kernel stops before it runs).
- [ ] A "Scheduled" side panel (list, pause/resume, run now, removed jobs) next to `/schedules`.
- [ ] Notify senders for `scheduler.failed` (a failed nightly job should reach the phone).

### Composer: editor and more commands
- [ ] Composer on CodeMirror 6: markdown with highlighted fenced code, Shift-Enter, paste and drop
      ported from the textarea; its autocomplete takes over the `/` popup (`commands.js`
      `complete`) and later `@path`.
- [ ] `/attach <path>`: the composer side of `fs-attach` (blob attachments on a `user` event,
      `ui.pickFiles`, `composer.attach({files})`). The backend and `web/attach.ts` exist.
- [ ] `/pause` / `/resume`: a new `agent-loop.pause` event that stops after the current tool call
      and can continue later (unlike Stop).
- [ ] `/undo` and `/redo`: undo forks the chat just before the last `user` event and switches to the
      fork; redo switches back to the branch it came from (forks are cheap, nothing is deleted, so
      redo is free). Repeated undo walks further back; the branch trail is UI state per chat.
- [ ] `/paste` (clipboard images).
- [ ] `/copy [n]`: copy the latest complete assistant reply (or the n-th from the end) as markdown
      to the clipboard.
- [ ] `/goal [text|pause|clear]`: a long-task goal. A `agent-loop.goal` event (user-postable) and an
      agent-loop context block that repeats the active goal to the model each turn; `/goal` alone
      shows it. Pairs with the scheduler (a periodic "check progress against the goal" job).
- [ ] `/btw <question>`: a side question answered from the chat's context without entering the
      conversation. Render the chat's context, `llm.complete` it with the question, show the answer
      in the output box. Logged as `llm_call` (cost and audit) but never rendered into the chat's
      model context. Needs a route (agent-loop or ui-web) since the browser cannot call the llm
      service.
- [ ] `@path` mentions (undecided; overlaps `/attach`): reference a file (`@src/a.py`, line ranges
      `@src/a.py#20-45`) or another chat (`@chat`), with completion from the composer's `@`
      popup. Decide whether a mention is a textual reference the agent reads with its own tools,
      or an attachment like `/attach`.
- [ ] `/status [plugins|<plugin>]` (built-in): this chat (running/queued, model, tools mode) and
      a harness summary: plugins loaded/failed (`GET /hello`), LLM provider ok (`/llm/config`),
      sandbox (`/code-exec/health`), pending approvals and folder requests (`/approvals`,
      `/access-requests`), scheduler jobs when enabled. `plugins`: every plugin with status,
      version, runtime and the error of failed ones. `<plugin>`: status, error, tools, services,
      capabilities used/denied (`/plugins/:id/capabilities`). Failures stand out.
- [ ] Plugin commands: `/py` (jupyter), `/git`, `/files`, `/open`,
      `/egress allow|deny`, `/paper`, `/cite`, `/trace`, `/alias`.
- [ ] `ui.command` from process plugins: works through `k.call` (`assets`, `contribute`,
      `http.route` are in `REMOTE_PATHS`) but is undocumented and untested. Add an example to
      `examples/plugins/echo-py` (`/echo <text>`: a `ui/cmd-echo.js` module calling a route the
      Python side registers with `p.k("http.route", …)`), a test that boots it and loads the
      contribution, and a `ui.command` paragraph in `PLUGIN_PROTOCOL.md` (the module is always
      browser JavaScript, whatever the plugin's language; how function handles are passed for the
      route handler).
- [ ] More built-ins on existing routes (candidates, pick before building):
      `/logs [level] [n]` (`GET /logs`, kernel log tail), `/requests` (pending approvals and
      folder requests in every chat; jump to one), `/queue` (queued messages, take one back:
      `DELETE …/queue/:qid`), `/search <q>` (all chats, `ui-web/search`), `/chats` and
      `/open <chat>` (switch by title, completion), `/restore <chat>` (archived chats),
      `/settings [plugin]` (open Settings on a plugin's card), `/restart [sandbox|kernel]`
      (`/config/sandbox/restart`, `/config/restart`, with confirm), `/replay <seq>` (dry replay of
      a logged request, agent-loop), `/diff <chat>` (agent-loop `/diff`), `/log` (download the
      raw JSONL), `/version` (kernel and plugin versions), `/reload` (reload the page).
- [ ] Plugin candidates: `/budget` (guard `/status`: today's spend per resource), `/mode <plugin>
      allow_all|always_ask` (guard approval modes), `/egress list` (the chat's allowlist),
      `/notify-test` (notify: send a test notification through every sender), `/mounts`
      (sandbox-podman data folders of this chat).
- [ ] Scope `sendMessage` (and `/approve`) once plugin-scoped UI tokens exist (Security below).

Estimate: about 1 h agent; review plus a browser check.


### Sandbox console (generic) and terminals
Built 2026-12-05 (changelog in `DESIGN.md`: private tools, `pty` contract, podman pty, exec
wrapper, tool-backed provider, `/sh`, audit kinds). Left:
- [ ] `npm run test:podman` with node-pty installed and an image built with `SANDBOX_INSTALL` `term`
      (`tput colors` = 256, vim, Ctrl-C, no leaked `podman exec`): written, not run here (no podman).
- [ ] Browser check left: reconnect after a kernel restart, a large paste, the command box with the
      trainer tools against a real VM (the page and the `/console inline` drawer were checked in
      Chromium against the test backend).
- [ ] Webmacs is separate (terminal passthrough patch); a VM PTY for the trainer is not planned.

## Later

### Plugins in other repos
- [ ] jupyter: notebook pane redesign. CodeMirror cells (shared with the composer through a
      `ui.editor` host API), outputs rendered (markdown, HTML tables sandboxed, ANSI colours,
      collapsed long output), an `In [n]` gutter, a stylesheet on the app's CSS variables (dark
      mode), and keyed in-place updates instead of a full redraw per poll (flicker, lost focus and
      scroll). About 1–1.5 h agent, after the composer editor.
- [ ] discovery: on `ImportError`, report it as such with `harness_plugin.describe_import_error`
      (the trainer plugin does; interpreter, location outside the sandbox, mounted or not).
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
- [x] Egress proxy over a Unix socket bound into the sandbox, own network namespace for every
      confined plugin and host (finding K).
- [ ] seccomp filter and cgroup limits for confined plugins (`systemd-run --user --scope` around
      bwrap).
- [x] Plugin hosts under bwrap (Node `--permission` alone is not a boundary).
- [ ] D-Bus for plugin hosts through `xdg-dbus-proxy` (notify-desktop popups).
- [ ] Confinement backends for macOS (Seatbelt, `sandbox-exec`) and Windows (WSL2 or AppContainer).
- [ ] Optional authentication for reads and `/hello` when the kernel is not on a single-user
      machine.

### Plugin runtimes
- [ ] Python helper: ordered output callbacks for `sandbox.spawn` (callbacks run in a thread
      each today), so process plugins can hold a sandbox process as easily as Node ones.
- [ ] Move the trusted plugins that do not need the kernel's privileges into plugin hosts (check
      code-exec, sandbox-files, trajectory, notify; sandbox-console runs in `host:console`).

### Carried over
- [ ] `maxSteps` per session (the other session settings are done).
- [ ] `sandbox-git` roots apply live (needs the root list moved from the `repo_import` description
      into a context block); env-file changes still need a kernel restart.
- [ ] Verify Claude and other non-Azure providers against the real APIs.
- [ ] Verify telegram and gmail against the real APIs (tested against fake servers only); optional
      Gmail inbound polling.
- [ ] Optional: a pattern allowlist for `bash` (for example `pytest *`), since grants match whole
      tools.
- [ ] Style enforcement: `tests/style.gate.mjs` (`npm run lint:style`) passes for JavaScript,
      TypeScript (types blanked by `tests/ts-erase.mjs`) and Python since 2026-12-09; it stays
      outside `npm test` until we decide to enforce it there.
- [ ] Browser e2e (`tests/e2e/run-ui.sh`) stops after the first scenario: the second `Send` click
      finds a hidden button. Pre-existing; the approval-card scenario passes on its own
      (`E2E_ONLY=always_allow`).

## Open questions

- [ ] Whether raw model thinking should be logged.
- [ ] Default egress allowlist beyond pypi.org, files.pythonhosted.org and registry.npmjs.org (for
      example huggingface.co).
- [ ] Notification channel to enable by default: Telegram, email or both (`notify` takes a sender;
      the channels live in the messaging repo).
