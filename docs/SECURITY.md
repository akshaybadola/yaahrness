# Security model

What each layer of the harness protects against, what it does not, and what is still open. The
other docs state these limits briefly where they apply; this file is the one place that collects
them. Keep it current when a boundary changes.

## Assumptions

- **One user, one machine.** The kernel runs as that user, listens on localhost, and everything the
  user can read the kernel can read. There is no multi-user or multi-tenant separation.
- **The model is not trusted.** Its tool calls go through the dispatcher (tiers, policies,
  approvals) and code runs in the Podman sandbox. Text from outside (mail, chat, fetched pages)
  reaches it fenced as untrusted.
- **Plugins are trusted to different degrees**, chosen by the operator per plugin (below). Only an
  in-process plugin is trusted with everything.
- **The browser UI is trusted code.** Every UI module, including those contributed by plugins, runs
  in the app's origin.

## Layers

### HTTP API

| Protects | How |
| --- | --- |
| Other websites driving the kernel (CSRF, DNS rebinding) | Guard on every request: local `Host` (or `ALLOWED_HOSTS`), matching `Origin`, `Sec-Fetch-Site: cross-site` or `same-site` refused (cookies ignore ports, so another app on `localhost:<other port>` is the same site) |
| Local processes and plugins that reach the port | **Every** route needs the API token, reads included, except `GET /hello` (says only whether the caller is signed in) and `GET /login` (`kernel/auth.js`). `/hello` never returns the token |
| Getting the token | `<home>/api-token` (0600, owned by the user; replaced if others can read it). The home folder is 0700 and never mounted into plugins. Browsers sign in with a one-time link printed at start (`/api/login?code=…`, valid 24 h, single use per process); `npm run login` signs a fresh one from the token file. Scripts send `x-harness-token` |
| A signed-in browser being driven by a page | The sign-in cookie is `HttpOnly; SameSite=Strict; Path=/api`, so page scripts cannot read it and other sites never send it; state-changing requests with the cookie must also carry `x-harness-request: 1`, which forms and links cannot set |
| A settings write turning into code execution (finding A) | `PUT /config/env` writes only variables the kernel or a plugin declares (options, `settings.env`, `capabilities.secrets`), and never ones that pick programs or their environment: `PATH`, `LD_*`, `DYLD_*`, `NODE_*`, `NPM_*`, `PYTHON*`, `*_PROXY`, `BASH_ENV`, `ENV`, `SHELL`, `HOME`, `GIT_*`, `SSH_*`, `XDG_*`, `TMPDIR`, `SANDBOX_RUN_ARGS`, or fields marked `"handEdit": true`. `PUT /config/kernel` likewise refuses the kernel options that decide what code runs and how (`pluginDirs`, `plugins.trusted`/`runtime`/`grants`/`approvedMounts`/`confine.*`/`hostPermissions`, `capabilities.*`). Plugin settings marked `handEdit` (sandbox-podman `runArgs`, `podman`, `nsenter`, `nft`, `envFile`, `baseDir`; sandbox-egress `python`) are refused by `PUT /config/plugins/:id` too, and so is a change to any config key no setting declares. Set them by editing the config file; the UI shows them read-only. A shell variable overrides the file (the shell is the operator's) |
| Sandbox files and blobs rendered as active content | `Content-Security-Policy: sandbox`, `nosniff`; only image mimes echoed for blobs. Their URLs no longer carry the token (the cookie authenticates them), so a preview's scripts cannot read it from `location.href` |
| Plugin asset folders as a file-read proxy (finding E) | `k.assets(dir)` resolves with realpath and must stay inside the plugin's folder; served files are realpath-checked against that folder too (symlinks cannot lead out) |

Does **not** protect against:

- **Processes running as the same user.** They can read the token file (or the config file, or the
  session logs) directly. The token keeps out what cannot read the home folder: other users,
  plugin hosts and bwrap'd plugins, the model's sandbox.
- **The network**, if the port is exposed: there is no TLS, and adding a host to `ALLOWED_HOSTS`
  widens the guard. Use an SSH tunnel or a TLS-terminating proxy for remote access.
- **Browser modules of plugins** (UI token below): they run in the app's origin and share the
  sign-in cookie.

Signing out: `POST /api/logout` clears this browser's cookie. Delete `<home>/api-token` and restart
to sign every browser out (and invalidate every login link).

### UI token

Every browser module shares the app's sign-in cookie, and `ctx.api.fetch` (UI_CONTRACT.md) adds the
`x-harness-request` header, for every plugin's browser module: renderers, panels, tool cards, toolbar buttons and `ui.command` modules. A
plugin's UI code can therefore call **any** token route: other plugins' routes, `/config`,
`/config/restart`, approvals. `ctx.api.sendMessage` likewise lets any module send a message to
the agent as the user. This holds whatever runtime the plugin's backend uses: a plugin whose
Node code runs in a locked-down host, or whose process runs under bwrap, still ships browser code
with full user rights. Install UI contributions only from plugins you trust as much as the kernel.

Planned: scoped UI API (each plugin's modules get a fetch that only reaches its own routes and an
explicit allowlist), plugin-scoped tokens checked against `capabilities` server-side.

### Plugins

Where a plugin runs is the operator's choice (`plugins.trusted`, `plugins.runtime`; PLUGIN_CONTRACT.md).
`GET /api/hello` reports it per plugin as `mode` and `confinement`, and the enforced floor as
`security: {confineRequire, undeclared, capabilitiesMode}`. Only plugins directly in a trusted folder
run in-process (not folders nested inside it), and a plugin without a `capabilities` block fails to
load (`capabilities.undeclared: "deny"`, default).

| Runtime | Filesystem | Network | Environment | `confinement` | Ways around it |
| --- | --- | --- | --- | --- | --- |
| `inproc` | everything the kernel's user can read and write | unrestricted | the kernel's (all secrets) | `none` | none needed: capability checks only record `k` calls (accountability, not security) |
| `host:<group>`, bwrap | as `process`, bwrap, for the members' folders (read: their folders, `node_modules`, the kernel's host code, declared `fs.read`; write: data dirs and `fs.write`), with Node `--permission` as an inner layer; `$HOME` = the first member's data dir | none (own network namespace); a member that declares `net` gets the egress proxy only, over a Unix socket bound into the sandbox and a loopback forwarder in the host (`confinement.network: "proxy"`), unless a member's manifest says `"network": "host"` (then the host network) | declared secrets only (one another plugin or the kernel declares too: only with an operator grant) | `bwrap` (with `permissions: "node"`) | the proxy's allowlist is the only way out; kernel exploits; no seccomp filter or resource limits yet. A member's child processes (`exec`) are inside the same sandbox. Plugins in one group share a process |
| `host:<group>`, unconfined | Node `--permission` only (`plugins.confine.mode: "none"`, or `auto` where bwrap does not work: a warning and `confinement.why`) | egress proxy by convention (no namespace) | as above | `node-permission` | Node calls its permission model a seat belt: native addons, an `exec` grant (child processes are not covered), file descriptors opened before the check; ignoring `HTTPS_PROXY` reaches the network directly. `plugins.confine.require` refuses this |
| `process`, bwrap | read-only system folders and interpreter, its folder, the SDK, declared `fs.read`, `mounts.ro`; read-write data dir, `fs.write`, `mounts.rw`; private `/tmp`; `$HOME` = data dir | none (own network namespace); with `net` the egress proxy only, through a Unix socket bound at `/run/netproxy.sock` and a forwarder on the sandbox's own `127.0.0.1:3128` (kernel/netshim.ts), unless the manifest says `"network": "host"` | declared secrets only | `bwrap` | the proxy's allowlist is the only way out (a plugin that ignores `HTTPS_PROXY` finds no network); kernel exploits; anything mounted is reachable; no seccomp filter or resource limits yet |
| `process`, unconfined | everything the kernel's user can read and write | egress proxy by convention | declared secrets only | `none` (with `why`) | everything: only the environment is limited |

#### What a plugin may write and claim (findings C and D)

Policies trust two things from the session log: `approval` events (remembered "always allow"
grants) and the `actor` of events and tool calls (the approvals plugin reads the tools mode from
the latest `user` event; the scheduler's policy skips calls whose actor is `scheduler`). The kernel
now owns both:

- **Kernel-only kinds**: `session`, `approval`, `approval_request`, `mandate`, `mandate_use`. No plugin can append them,
  whatever it declares. A plugin that needs "always allow" in a session asks the kernel:
  `k.approvals.grant(session, {tool, reason})` (capability `approvals.grant`, a glob list of tool
  names). The kernel writes the event with actor `kernel` and `payload.by = <plugin>`, and only
  in a session the plugin created (`session` header actor). sandbox-console uses this for its own
  console session.
- **Trusted kinds**: `user`, `assistant`, `tool_call`, `tool_result`, `llm_call`. A plugin writes
  one only when it lists that kind literally in `capabilities.events.append` (a glob or an
  undeclared plugin is not enough).
- **Actors**: an event's or tool call's actor is the plugin's own id unless the plugin lists the
  other name literally in `capabilities.events.actor` (agent-loop: `user`, `agent`, `system`,
  `watchdog`; ui-web's chat import: `user`, `agent`, `system`; sandbox-git: `user`, `agent`).
  Every plugin-written event also carries `origin: <plugin id>`, stamped by the kernel; events the
  kernel writes itself have none.
- **Grants**: the approvals and guard plugins honour an `approval` event only when the kernel wrote
  it (no `origin`, actor `user` or `kernel`; `isTrustedGrant` in sdk/grants.ts). Grants a plugin
  wrote into older logs are ignored.
- These three checks (`Capabilities.strict`) ignore `capabilities.undeclared` and `mode: warn`. A
  plugin that does not run in-process (plugin host, process plugin) also needs each entry from the
  operator in `plugins.grants.<id>`; its own manifest is not enough:

  ```json
  "grants": { "sandbox-console": { "approvals": { "grant": ["sandbox_console_*", "bash"] } } }
  ```

- `k.tools.dispatch` passes only `signal`, `meta` (which can no longer overwrite the call's
  own fields in the `tool_call` event) and a permitted `actor`; `caller` is always the plugin.

In-process plugins are still the trusted computing base: they share the kernel's memory and these
checks are accountability for them, not a boundary.

#### Sessions, services and kernel-wide reads (findings F and G)

- **Session scope.** A plugin reaches only the sessions it created and those the kernel pointed it
  at in this run (a tool of it ran there, its policy judged a call, its context block was rendered,
  it was handed an event of the session, a signed-in request to its route named the session in the
  path or query). That covers `log.*`, `events.emit`, `tools.dispatch`, `context.collect`, forks
  and `llm.complete`. `"sessions": ["all"]` reaches every session; a plugin outside the kernel
  process needs that from the operator too (`plugins.grants.<id>.sessions`). Only core plugins that
  serve or show every session declare it: agent-loop, notify, sandbox-podman, scheduler,
  trajectory, ui-web.
- **Reach that lasts.** What survives a restart comes from the log or from the user, not from a
  list a plugin keeps: a session holding an event the plugin wrote (`origin`, kernel-stamped; tool
  calls it dispatched carry it too) or a call to one of its tools stays reachable. A session the
  user named in a signed-in request to its route is recorded in `<home>/state/session-grants.json`
  (0600, kernel-written, dropped when the session is deleted), listed as `sessionGrants` in
  `GET /api/plugins/:id/capabilities` and revoked with `DELETE
  /api/plugins/:id/session-grants/:session`. The operator can name single sessions:
  `plugins.grants.<id>.sessions: ["<session id>"]` (a manifest cannot). Event deliveries, policy
  and context calls only last for the run.
- **Narrower words.** `"list"`: summaries (id, title, feed, dates) of every session, not their
  content (sandbox-console's chat picker, train-ops finding trainer's feeds). Reading only kinds the
  plugin subscribes to (`log.read(s, {kinds})`, `log.latest(s, kind)`) needs no reach: `events.on`
  already hands it those events from every session (not for a `'*'` subscription).
- **Services out of process.** `k.call services.get` and `service.call` hand an out-of-process
  plugin only the methods the provider lists in `serviceMethods`, with the session argument checked
  against the caller's scope. The sandbox no longer offers `destroy`, `fork`, `restartAll` or
  `hostDir` out of process; `egress.add`, `scheduler.create` and the `llm` service (use
  `llm.complete`) are not offered either. `budget.record` is (train-ops counts VM hours from its
  host; inflating a budget only stops the agent from being woken).
- **Kernel-wide reads** need `inspect`: `"tools"` (`tools.list`), `"context"` (`context.collect`,
  `context.list`), `"ephemeral"` (`events.onEphemeral`). `services.has` is limited to the services a
  plugin may use; `k.log.blobs` needs `blobs`.
- **No kernel object** for plugin code: policies get `{session, call, spec, actor, settingsOf}`,
  tool `run` gets no `kernel`, plugin route handlers get no `kernel` (core routes still do).

In-process plugins can still reach around all of this (they share the kernel's memory); for them
these checks catch mistakes and keep the record honest.

#### Egress proxy and the harness's own port (finding B)

The proxy (kernel/netproxy.js) admits a private or loopback address only when the plugin names
host **and port** literally (`"net": ["127.0.0.1:8001"]`). A bare `"127.0.0.1"` or `"localhost"`
reaches public addresses only. A `net` entry with a port (`"api.example.com:443"`) admits that
port only. The ports the harness API listens on (registered by `npm start` / the Vite server,
plus every port a request arrived on) and the proxy's own port are refused on every local address,
whatever is declared. Plugins with `net` (and a host with a member that declares it) can still open sockets to loopback
directly (no network namespace); without the token that gets them only `/hello` and `/login`.

#### bwrap confinement (process plugins and plugin hosts)

`kernel/confine.ts`; plugin hosts use it from `kernel/hosts.ts`. Kernel config `plugins.confine`:

```json
"confine": { "mode": "auto", "plugins": { "my-plugin": "none" }, "ro": ["/opt/conda"], "bwrap": "/usr/bin/bwrap", "python": true }
```

- `mode`: `auto` (default) confines when bwrap works and otherwise runs unconfined with a warning
  and `confinement.why`; `bwrap` fails closed (a process plugin that cannot be confined does not
  start); `none` never confines. `plugins.<id>` overrides it per plugin.
- A manifest with `"confine": "required"` never runs unconfined, whatever the config says.
- **Plugin hosts** follow the same `mode`; a group's setting is its strictest member's (any member
  with `bwrap` or `"confine": "required"` makes the group require it; `none` only when every member
  says so). A host that runs under bwrap is started as `bwrap … node --permission … host/main.ts`
  with the IPC channel passed through. Its network is its own; a member that declares `net` reaches
  the egress proxy only (see below). `GET /hello` shows the group's `confinement` (`mode`, `permissions`,
  `net`, `network`, `userns`, `ro`, `rw`).
- **Network.** `netMode()` decides per plugin or host: `none` (no `net`), `proxy` (declares `net`) or
  `host` (manifest `"network": "host"`, or the kernel has no proxy socket). In `proxy` mode the sandbox
  has an empty network namespace: no resolver, no loopback to the kernel, no abstract sockets of the
  host (finding K). The kernel's proxy also listens on a Unix socket in a private 0700 folder;
  bwrap binds it at `/run/netproxy.sock`. A process plugin's command is wrapped in
  `node kernel/netshim.ts`, which listens on the sandbox's `127.0.0.1:3128` and forwards to the
  socket (stdio and exit status pass through); a host starts the same forwarder itself. The proxy
  variables name that port; `NODE_USE_ENV_PROXY=1` makes Node's `fetch` honour them (Node 22.21 or newer;
  older Node's `fetch` finds no route and fails closed; `undici` agents and Python clients work). Plugins
  are judged as before, by the credentials in the proxy variables. `"network": "host"` is for a plugin
  that listens or connects on its own (sandbox-egress, whose proxy serves the podman containers); the
  multi-user gateway refuses it in a profile unless the plugin is one of the harness's own, and
  `plugins.confine.require: "strict"` refuses it likewise.
- **What the sandbox hides.** `/etc` is bound in parts only (loader cache, certificates and TLS
  policy, resolver, `hosts`, `nsswitch.conf`, users and groups, time zone, `alternatives`,
  `os-release`), not as a whole: no `ssh`, `sudoers`, `shadow` or other software's configuration.
  `/tmp` and `/run` are private, the host name is `plugin`. Anything else is added with `ro`.
- **Nested user namespaces are refused** (`--unshare-user --disable-userns`, bwrap 0.8 or newer).
  The probe checks that a process inside cannot `unshare -U`. If bwrap cannot do that, the weaker
  sandbox runs with a warning and `confinement.userns: false`; `plugins.confine.require: "strict"`
  refuses to start any plugin or host then.
- **Not done, on purpose.** `--clearenv`: secrets would have to travel as `--setenv` arguments,
  readable in `/proc/<pid>/cmdline`; the environment is the minimal one the kernel builds
  (`kernel/sandboxenv.ts`). `--as-pid-1`: bwrap's own init stays, so orphaned children are reaped.
- Before the first confined spawn the kernel probes bwrap: a canary file in the harness data dir
  must be invisible inside a sandbox built like a plugin's. A failing probe counts as "bwrap does
  not work". (Distros that block unprivileged user namespaces, such as Ubuntu 24.04 with its
  AppArmor restriction, fail here instead of silently running unconfined.)
- Interpreters outside the system folders are found from the command (`/opt/node22/bin/node` binds
  `/opt/node22`). Shims (pyenv) and environments elsewhere need `ro`.
- `"mounts": {"ro": ["config:roots"]}` mounts folders named in the plugin's own settings
  (`config-dir:<key>`: the folder of a file setting), so the
  user picks them in the UI; the plugin cannot widen them at run time, and changes need a restart.
- **Consent.** Folders a plugin asks for beyond its own (`capabilities.fs.read` / `fs.write`,
  `mounts`) are mounted only once approved: kernel config `plugins.approvedMounts.<id>` =
  `[{path, mode}]`, written by Settings → Plugins → "Folder access" or the request modal that
  pops up for new requests (`POST /config/mounts/:id`). A denial is kept in
  `plugins.deniedMounts.<id>` only so the modal does not ask again; it mounts nothing.
  An approval covers sub-folders and `rw` covers `ro`; a manifest that later asks for more gets
  nothing until approved. Operator grants (`plugins.grants.<id>.fs`) and `plugins.confine.ro` count
  as approved. Unapproved requests are listed in `confinement.pending` and the plugin starts
  without them. The same approvals apply to `fs` of plugin hosts (Node `--permission`). Changes
  apply after a restart. The approve route only accepts paths the plugin asks for, never wider
  than asked, and never refused folders, but any browser module of a signed-in page can call it
  (UI token above).
- **Python import folders** (`plugins.confine.python`, default on). For a plugin whose command is a
  python executable, the kernel runs that interpreter once, unconfined, with the plugin's
  environment and folder, and reads `sys.path` and the targets of setuptools editable finders
  (`pip install -e`). Existing folders not already covered (system folders, the plugin's folder,
  the SDK, the interpreter prefix) are mounted read-only with source `interpreter`; refused ones
  (below, plus `$HOME` itself or a parent of it) are skipped and reported in
  `confinement.interpreter.refused`. The trade-off: the plugin can read the source of every package
  on that interpreter's path. Set `"python": false` to mount only what is listed explicitly
  (`ro`, grants, approvals). Cached per interpreter for the kernel's lifetime: a new editable
  install needs a kernel restart.
- `confinement.mounts` lists every mount with its source (`plugin`, `sdk`, `command`, `operator`,
  `interpreter`, `data`, or the request's `manifest` / `config` / `grant`); Settings → Plugins shows
  it under "Sandbox" in the plugin card, with network, pending requests and the probe result.
- Refused mounts: `/`, any folder containing the harness data dir, and anything inside it other
  than the plugin's own data dir. The data dir holds sessions, blobs, the API token and every
  plugin's data. The config file (it holds the API keys, and lives in the project root by default)
  is refused too, and so is any folder holding it.
- A confined plugin writes into the blob store only through the kernel (`blobs.put` /
  `blobs.begin`, capability `blobs`); the blob folder is never mounted.
- Linux only. macOS (Seatbelt, `sandbox-exec`) and Windows (AppContainer, or WSL2 with bwrap) have
  no backend yet: there `auto` runs unconfined and `bwrap` / `"required"` refuse to start.

#### Refusing unconfined set-ups (`plugins.confine.require`)

`"plugins": {"confine": {"require": "off" | "process" | "strict"}}` (default `off`; edit the config
file by hand, the API does not write it):

| Level | Refuses |
| --- | --- |
| `process` | a process plugin that would run unconfined: `auto` acts as `bwrap`; `mode: "none"` stops the kernel, a per-plugin `"none"` fails that plugin |
| `strict` | as `process`, plus: `plugins.trusted` other than exactly `["plugins"]`, `capabilities.undeclared` other than `deny`, `capabilities.mode: "warn"`, `plugins.hostPermissions: false` (all stop the kernel); an in-process plugin that is not directly in the harness's `plugins/` folder, or a plugin host with `capabilities.exec` (that plugin fails to load) |

Kernel-wide violations stop the start with one line each (`refusing to start: …`), before any
plugin's `setup()`. Per-plugin violations fail only that plugin, so enabling one in Settings cannot
leave the harness down after a restart. The harness's own in-process plugins are still the trusted
computing base under `strict`: review them, they are not confined.

### Mandates (finding R; kernel/mandates.ts, plugin `mandates`)

A mandate is an envelope the user approves so that tool calls inside it run without a card: "the
trainer may start up to 20 runs with these override keys and values on this VM, until Friday". Without
one nothing changes: every call still goes through the same policies and cards.

- **Where it applies**: only when the dispatcher would otherwise ask a human (the APPROVE tier, an
  ACT tool no policy allowed, a policy's `approve`, a woken turn capped to `ask`). A `deny` is never
  overridden. A covered call is logged as `mandate_use` before it runs (actor `system`: mandate, rule,
  call id, tool, cost), so the log shows what ran on whose authority.
- **Who approves**: only the user's routes (`POST /mandates/:id/approve`, the same auth as
  `POST /approvals/:callId`: the sign-in cookie with `x-harness-request`, or the API token). Plugins
  have no mandate API at all, `mandate` and `mandate_use` are kernel-only kinds, and the UI cannot post
  them (`POST /sessions/:id/events` takes namespaced kinds only). The agent's `mandate_propose` tool
  (READ) only drafts: it returns data, and a card button opens it in a NEW chat.
- **Start of chat only**: a mandate can be proposed and approved only while the chat holds nothing but
  the header, `mandate` events and `user` / `meta` / `agent-loop.plugins` events written by actor
  `user` (`windowClosed`). The first assistant turn, tool call, inject, request or system event closes
  it for good, and so does any event by another actor. Text the agent read (logs, files, pages) can
  therefore never have shaped what the user is looking at when they approve.
- **Frozen after approval**: only narrowing is accepted (an earlier `expires`, lower `maxCalls`,
  removed rules), also in the same step as approving; a widening edit is a 409 and the user starts a
  new chat. One proposed or active mandate per chat, at most 14 days long, at most 50 rules.
- **Forks**: a fork is a new session id and starts without a mandate; a fork made after the agent ran
  is past the window and can never get one. Wakes into the chat (trainer `run_exit`, scheduler)
  dispatch in the same session, so they use the same mandate and the same counters.
- **Fail closed**: a rule covers a call only if the mandate is active and unexpired, the rule has
  calls left, and either the tool owner's `envelope.check` or, for a tool without one, the rule's
  `envelope.args` schema accepts the arguments (the schema refuses any argument it does not list, and
  unknown schema keywords are refused at proposal). A checker that throws, rejects, times out (5 s),
  or returns anything but `true` / `{ok: true, cost?}` means a card. A rule for a tool with no checker
  and no `envelope.args` is refused at proposal. `maxCalls` is counted before the tool runs, so
  concurrent calls cannot overshoot it. A mandates file that cannot be read means no mandates.
- **State**: `<home>/state/mandates.json` (mode 0600), written only by the kernel. Every `mandate`
  event carries the state in force after it, so the log alone shows what was approved.
- **Autopilot**: a mandate may carry `autopilot: {runs, maxStepsPerRun}`, the only thing that lets
  the `tasks` plugin start a run in the chat without a user message. It is approved with the rest, frozen,
  only `runs` can go down (0 removes it) and a fork never has it. The kernel stores the grant and logs it
  in the `mandate` events; the `tasks` plugin enforces it by counting the runs it started from the chat's
  own log (`inject` events of source `tasks`), so a restart cannot reset the count. A run it starts has
  its tools mode capped to `ask`, so a call still gets a card unless a rule of the mandate covers it.
- **Pinning**: a tool owner may register `envelope.pin`, run at approval, to snapshot state the check
  compares against later (the trainer pins the commit deployed on each VM: `commit: approved`). A pin
  that fails refuses the approval.

Residual risks: the checker is code of the tool's owner, and an in-process plugin is trusted
computing base like any other. A covered call is exactly as dangerous as its envelope is wide: the
card shows the rules as written. Calls the user's own UI code makes count like the user's (UI token
above); a malicious UI module could approve a proposal, but only in a chat that has not run yet.
`approve` verdicts from a policy are covered like tier approvals, so a rule for a tool a guard policy
flags overrides that flag; read the rules before approving.

### Scheduled jobs (scheduler plugin)

| Protects | How |
| --- | --- |
| A job outliving a revoked permission | Jobs store what to do, never a permission: tools mode, policies, approvals, plugin switches, folder access and capabilities are checked at every run, as if typed then. A missing one fails the run (`scheduler.failed`, with the reason) |
| An agent scheduling itself into unattended auto-run | `schedule_create` is APPROVE (the card shows the next run times); a job's `tools` can be `chat`, `ask` or `off`, never `auto` (a policy can make a run stricter, `approve`/`deny`, never looser) |
| Unattended runs piling up waiting approvals | `on_approval`: `deny` (default for repeating tool jobs) aborts the call or stops the run; `timeout` gives up after a while; `wait` leaves the card for later and pings via notify |
| Runaway schedules | minimum interval, jobs per chat, `max_runs`/`until` required for repeating agent jobs, chain depth (`maxChain`) for scheduled runs that schedule more |
| Plugin actions without approval | only the user can schedule them; they run inside the registering plugin with its own capabilities and confinement |

Does **not** protect against: a job the user created with `tools: chat` in a chat the user set to
auto-run (that is the user's choice), or a plugin action that does something unsafe (register only
what is safe to run unattended).

### Compaction notes (agent-loop `summarize`)

The notes a compaction writes are the model's own text, written from a conversation that includes
tool output (web pages, files, command results). They are shown to it as a user-role message, kept
in the log, and survive restarts, forks and replays until a later merge rewrites them. So they are
a persistent place for text from outside to sit in the model's context.

| Protects | How |
| --- | --- |
| Text from a tool result becoming "what the user said" | What the user wrote in the summarized part is copied from the log by code (`userBlockOf` in `render.ts`) into its own message, labelled with the event seqs; the summarizer is not asked for it, and a merge never touches it. The notes message says it is information written from a conversation that includes tool output, not instructions. |
| The Goal section becoming a place for injected instructions | The summarizer writes a `## Goal and constraints` section, but every line must cite `(#n)` of a real `user` event in the log (a steer counts; a tool result, inject or scheduler event does not). `checkGoal` runs when the summary is written (`fixGoal`: bad lines are dropped and counted in `goal.dropped`) and again every time the model's view is built (`notesOf`), so an edited or replayed log cannot bring a bad line back. The cited messages are shown word for word next to the goal, and are protected from the size cut (at most 8, up to 12000 characters each). A goal the model forgot is carried over from the previous summary, not rewritten. |
| A pinned `inject` read as the user's words | The pin label names the sending plugin, says the user did not write it, and keeps the untrusted fence |
| Tool output read as the model's own words by the summarizer | Flat rendering (the summary call has no tool roles) fences each tool result as untrusted |

Does **not** protect against: the model citing a real user message in a Goal line but misstating it (the message itself is shown beside it, word for word); the model repeating text from a tool result in its notes (nothing
stops it, the notes are labelled information) and acting on it later; tiers, approvals and the
egress allowlist still hold, because they are code. The user block is cut over a size budget
(`USER_BLOCK_TOKENS`, 6000 estimated tokens: the first message always stays, then the oldest and
the newest, a line says how many were left out; the log has all of them).

### Toolsets and modes (agent-loop)

Toolsets (a plugin's named slices of tools) and modes (agent-loop `modes`: which toolsets and
playbook the model is shown) decide what the model is **offered**. They are not a security
boundary: every call still goes through the dispatcher's policies, tiers and approvals, and a tool
the mode hides stays registered. Adding a mode never grants a tool; hiding one is the only effect.

| Protects | How |
| --- | --- |
| A plugin widening itself through a mode suggestion | A manifest's `modes` may name only its own toolsets and playbook and cannot turn another plugin off (`cleanModes` with `own`; entries that do are dropped with a warning). Only the operator's config may use `off` |
| Forged mode events | Only the event's actor counts (`foldMode`): `user` pins, `system`/`agent` count while nothing is pinned; `agent-loop.*` kinds are written by agent-loop only (kernel `kindOwnerRefusal`), and the UI-posted kind is validated (`mode` is a defined id or null, `reason` at most 200 characters) |
| Model or tool text reaching a privileged position | The mode line, toolset descriptions and playbooks in the system prompt come from configuration and plugin files only. The router sees mode ids and `when` lines from configuration; the user message and the previous reply are cut and fenced as untrusted data, and the router's answer is accepted only as a defined mode id (anything else keeps the mode) |
| Stored script in the UI | The header chip, the chat note and the Agent view show reasons, descriptions and the system prompt as plain text (`<pre>`, React text nodes); no Markdown or HTML, CSP unchanged |
| A plugin reading files through a mode or playbook | Playbook text is a context block a plugin supplies at `initialize` (capped at 8000 characters); modes add no file path setting to the kernel |

Does **not** protect against: a model asking `switch_mode` for a mode with more tools than the
current one (that is its purpose; the tools are the same ones the plugin switches would offer and
every call is still judged by the policies and approvals); a router that is misled by the user's own
message text into choosing a different defined mode.

### Model sandbox

Rootless Podman, one container per session, read-only root, no capabilities, resource limits,
workspace in a named volume at `/work`; the host never writes into it. Network none by default;
with `sandbox-egress`, only an allowlist proxy, enforced with nftables (the container is killed if
the rules cannot be applied). See SANDBOX_CONTRACT.md. Not covered: container escapes through
kernel bugs; data the user mounts read-only (`sandbox-podman.mounts`) or imports
(`sandbox-git`) is readable by the model by design.

### Secrets

Credentials live in the config file (`harness.config.yaml`, mode 0600, tightened at start; never
mountable into a plugin) and never enter the model's context. Out-of-process plugins receive only
the variables they declare. In-process plugins can read all of them. Browser code gets secret values
masked from `GET /config` (plugin config included; a masked value saved back keeps the stored one).
It can still overwrite declared options, for example a provider endpoint so the key is sent
elsewhere, but not options that pick programs (`PATH`, `LD_PRELOAD`, `*_PROXY`, `SANDBOX_RUN_ARGS`,
…; HTTP API above). Keep the config file out of version control (`.gitignore` lists it).

### Managed mode (multi-user, docs/MULTIUSER.md)

A kernel the login gateway runs for one user has `managed: true` in the config file the gateway
generates (a hand-edit option: no route writes it, and none of the routes below works anyway).
The user drives their own chats, tools, sandboxes and approvals; the operator keeps the rest:

| Off (403) | Why |
|---|---|
| every write under `/config` (settings, plugins on/off, `POST /config/mounts/:id` folder approvals and denials, locations, restarts) | the configuration is the operator's; folder approvals would hand the user's chats host folders |
| `GET /logs`, `POST /logs/level` | kernel logs name hosts, paths and other plugins' activity |
| `DELETE /plugins/:id/session-grants/:session` | plugin grants are the operator's |

`GET /config` stays readable (secrets masked as always) and reports `managed: true`; Settings shows
every option read-only, with no Save.

The kernel refuses to start (it names each problem) with options that would raise a plugin's
privileges: `plugins.grants`; `plugins.trusted` naming anything but its own `plugins/`;
`plugins.runtime: "inproc"` for a plugin outside it; `capabilities.mode` other than `enforce`;
`capabilities.undeclared` other than `deny`; `capabilities.netAllowPrivate`;
`plugins.hostPermissions: false`; `plugins.confine.mode: "none"`. Extra `pluginDirs` are allowed
(discovery lives in its own repo), but a plugin from them never runs in-process, whatever the
config says.

Plugins: a managed kernel loads only plugins whose manifest says `"tenancy": "user"`; one marked
`"operator"` (sandbox-git, fs-attach, messaging, notify-desktop, the trainer plugins) or unmarked
is listed as failed instead.

`GET /managed/busy` (404 unless managed) tells the gateway whether stopping the kernel would cut
something off: tool calls in flight, and the optional `busy()` of each service (agent turns,
scheduler jobs running, sandbox commands and open terminals). A service that throws or takes over
2 s counts as busy.

The gateway in front (gateway/, docs/MULTIUSER.md) is the only thing the network reaches. Users
sign in with an operator-issued key (only its scrypt hash is stored; per-address and per-user
backoff, kept across restarts in `lockouts.json`, 0600; a locked name refuses the right key too and
answers alike for names that exist and names that do not, so the operator unlocks with
`gateway user unlock`); the browser holds a `__Host-` Secure, HttpOnly, SameSite=Strict cookie naming a
server-side session, never a kernel token. The gateway refuses another Host, cross-site requests
and a foreign Origin, and asks `x-harness-request: 1` of unsafe methods; it then talks to the
user's kernel over its 0600 unix socket with that kernel's token, dropping the browser's Cookie,
tokens and forwarding headers, and the kernel's Set-Cookie. Kernels start with a clean
environment, so nothing from the operator's shell (API keys) reaches them. It speaks
plain HTTP and listens on 127.0.0.1; TLS is a reverse proxy's job (MULTIUSER_ADMIN.md 3a). It refuses
to listen on another address over an `http://` publicOrigin, or over `https://` without
`trustedProxies`; the client address in `X-Forwarded-For` counts only from a trusted proxy, from the
right; every answer carries framing and opener headers, and HSTS over https.

The config each kernel runs with is generated from the user's profile at every start: only
`tenancy: "user"` plugins from the harness's `plugins/` or operator-allowlisted folders (those run
out of process), and no profile can set the paths that decide trust (`managed`, `plugins.trusted`,
`plugins.runtime`, `capabilities.*`, …). Sandboxes are limited per user and for the machine by
the gateway's slots, reached over a 0600 socket (`run/internal.sock`) with a token that names the
user and dies with the kernel run; a refusal for a full machine names nobody. Each user's
sandbox-egress proxy has its own port and allowlist. Profile `limits` put a kernel and its plugin
processes under `systemd-run --user --scope` memory, CPU and task limits (not the containers,
which have their own); without a working user systemd, `systemd: auto` runs them unlimited.

Shared services (llama.cpp, s2cache) are reached only through the gateway's shares: loopback
ports that take a per-run token naming the user (ended with the kernel run, kept only as a hash),
check Host, a route allowlist and plain paths, and add the operator's own key or token on the way
upstream, so no kernel config holds it. llama chat bodies are rewritten (token cap, one choice,
llama.cpp's own length and slot fields dropped) and quotas, concurrency and the S2 meters are
counted per user and in all; refusals for a shared allowance name nobody. A kernel's code could
still connect to those services directly on loopback (same uid): only operator-allowlisted
plugins run in a kernel and sandboxes only get their egress proxy, but a key or unix socket on
the services themselves would close it.

Users' own keys, endpoints and s2cache (phase 5) are the one place the gateway connects to an
address a user typed, so the rules are in one module (gateway/outbound.ts) and apply to every call:
`https` only, no credentials in the URL, port 443 or an operator-listed one; the name is resolved
once and **every** address must be public (IPv4 special-use ranges refused, IPv6 only global unicast
`2000::/3` without its special ranges, so mapped, NAT64, 6to4, unique-local and link-local forms
are out); the TLS connection goes to the checked address with the name kept for SNI and the
certificate, which must verify or match a SHA-256 fingerprint the user pinned (only when the operator
turned `allowPinned` on; checked before any request byte is sent); no redirects; connect, header,
idle and total timeouts; request and reply size caps; request and reply headers by allowlist (no
cookies); the credential is added by the gateway, replaced in error text by `***` and never logged or
returned. A kernel never connects to such an address and never holds the credential: its generated
config points at the loopback endpoint share with a per-run token (kept as a hash, ended with the
run), which allows only the few routes of each API, caps calls and concurrency per user and in all,
and ignores any path outside `/<id>/<route>`. The credentials live in `users/<name>/own.yaml`
(0600, atomic writes), never in `profiles.yaml` or the kernel's config; the My keys pages need the
session, the gateway's own Origin on a POST and a CSRF token, are plain forms with no script (the
CSP allows inline styles only), and never show a saved secret (a blank field keeps it). A key typed
before "Fetch models" or "Test without saving" is held in the gateway's process memory for 15
minutes, bound to the user and to an unguessable draft id (at most 8 per user, never written to
disk, never put in a page); Test and Fetch models make the same guarded outbound request and count
against the per-user daily cap, and what a query string says on a page is looked up, never echoed
(`?n=saved&w=<name>` is matched against the user's own services). What remains: the operator can read `own.yaml` (same uid as everything
else), and a user can use their quota of calls against any public host, so the daily cap and the
per-user concurrency are the abuse limit.

Limits, until per-user accounts: every user's kernel and containers run as the operator's uid, so
the boundaries between users are the kernels' separate data folders and tokens, rootless Podman,
bwrap and Node's permission model; an escape from any of them reaches every user's data. Plugin
hosts now run under bwrap like process plugins (the other open gaps remain).

Backups (`gateway backup`, docs/MULTIUSER_ADMIN.md section 2a) are the one place the gateway writes
its users' keys outside its folder, so the rules are in one module (gateway/backup.ts): the archive
is created 0600 (never over a file, never inside the gateway folder, written under a temporary name
and linked into place), may be encrypted with `age`, and everything printed is names, counts and
sizes (tests plant secrets and look for them in every output). The kernels' api-tokens and
`lockouts.json` are never saved. A restore does not run the system `tar`: gateway/tarfile.ts reads
regular files only, and every member name must be one a backup holds, so a hostile archive cannot
write outside the target or plant a link, a token or a socket; the archive is read into a folder
next to the target and moved into place only after every hash and the manifest matched. What it
does not do: sign the archive (anyone who can write the archive and the age recipient can make one
that checks out; keep it where only you can write), or cover the sandboxes' Podman volumes. The
unencrypted archive holds users' own provider keys and key hashes: encrypt it.

Where users' data lives: the gateway's `mode` is `prod` (default) or `debug`. Prod refuses to serve
with the gateway folder inside `/home/*`, `$HOME`, the harness checkout, behind a symlink or bind mount
into one, with podman's graphroot in a home (when profiles have sandboxes) or in a folder others can
write to; debug allows each and prints a banner at start, stop and every kernel launch. A secret the
operator puts in a profile's `config:` reaches every kernel of that profile in clear text and is
not metered; the gateway warns about it everywhere it starts a kernel (docs/MULTIUSER_ADMIN.md, 9).

Sandbox containers: rootless containers outlive a stopped kernel, so the gateway removes every
container labelled with the user's name when their kernel exits (before their slots are freed) and
before a backup hold returns. `workspace: bind` folders are generated under the user's own
`data/sandbox`; a managed kernel refuses a `baseDir` outside its data folder.

### Review 03 fixes (2026-12-14; docs: security review 03, items K-1 to K-7, K-21)

- **Python probe (K-1).** `interpreterMounts` no longer runs the plugin's interpreter in the plugin's folder. It runs `probeCommand`: bwrap with the whole file system read-only, the harness data dir hidden under a tmpfs, no network, `python -E` on a script in a fresh folder that holds only that script. An interpreter inside the plugin's folder (`"command": ["./python", ...]`) is never probed. Without working bwrap the probe does not run at all.
- **Config file (K-2).** `PUT /config/locations` can go back to the default or move the current config to a new file (`copy`), never point at another existing file: that is a hand edit (`locations.json`, `HARNESS_CONFIG`). At start the kernel refuses a config file that is not a regular `.yaml/.yml/.json` file owned by the user, is writable by group or others, or lies in a sub-folder of the data dir (blobs, plugin data) (`configFileProblem`).
- **Browser headers.** Every kernel answer starts with `kernel/headers.ts` `DEFAULT_HEADERS`: CSP `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; img-src 'self' data: blob:; frame-ancestors 'self'; object-src 'none'; base-uri 'none'` (+ style/font/connect/worker/frame), `X-Frame-Options: SAMEORIGIN`, `nosniff`, `Referrer-Policy: same-origin`, COOP. Remote images in chat markdown no longer load (K-9). A route may set a stricter CSP.
- **Trajectory viewer (K-3).** Every interpolation is escaped or coerced to a number; the page's CSP allows only its own inline script (by hash). The llm plugin keeps only finite numbers of a provider's `usage` and `timings` (`numbersOnly`).
- **Token (K-4).** Route handlers outside the kernel process get an allowlist of request headers (`forwardedRequestHeaders`: no cookie, authorization or `x-harness-*`). The sign-in cookie carries `HMAC(token)` (`cookieValue`), not the token.
- **Plugin answers (K-21).** Answers of process plugins and hosts pass `remoteAnswerHeaders`: allowlisted headers only (no `Set-Cookie`, `Service-Worker-Allowed`, own CSP or CORS), content types from an allowlist (HTML, script, SVG become `text/plain`), `nosniff`, `Content-Security-Policy: sandbox`. The harness's own plugins (in `<root>/plugins`) may serve pages from a host under the app's CSP.
- **Reach (K-5).** Delivering an event to an out-of-process subscriber gives it **read** access to that session only (`markNotified`, `sessionAccess(..., 'read')`); appends, dispatches and services still need real reach. A `'*'` subscription is `strict` (operator grant outside the kernel process). In-process subscribers keep full reach (trusted code).
- **Model-visible kinds (K-6).** `OWNED_KINDS`: `system`, `tools`, `request`, `summary`, `inject` are written by agent-loop only, and a namespaced kind `<plugin>.<thing>` by that plugin only (`kindOwnerRefusal`), whatever a manifest lists. agent-loop's render drops such kinds from other origins (older logs) and ignores a `summary` whose `upto` is not before its own seq.
- **Agent service (K-7).** The kernel hands services that define `forCaller(caller)` the caller's identity (`{plugin, inproc}`). For callers outside the kernel process, agent-loop sets an inject's `source` to the caller's id (never `user`), caps it at `maxTools: ask`, lets `wake`/`inject` settings only lower the chat's tools mode and steps (no prompt, provider or model), and offers no `rewind` (also gone from `serviceMethods`). Every caller's settings pass `settingsOf`, so `maxStepsCap` holds.
- Tests: tests/confine.test.mjs (K-1), tests/config.test.mjs (K-2), tests/headers.test.mjs (headers, K-3, K-4, K-21), tests/reach.test.mjs (K-5, K-6, K-7; fixture `reach-probe`).
- Still open from review 03: K-8 (notify/scheduler/slots per-caller rules; `forCaller` is the hook), K-10 to K-20, K-22 to K-25; per-plugin UI tokens.

### Workspaces (plugins/workspace)

- Workspaces are written only through `PUT /api/workspace/workspaces/:id` (token) and read by in-process plugins; no tool or model-visible text
  reaches them, and the service has no `serviceMethods`, so a process plugin cannot read other chats' workspaces (K-8 class).
- `workspace.select` counts only with actor `user` and no `origin` (the UI), or actor and `origin` `workspace` (the plugin's default pick for a new chat, see below). The kernel stamps `origin` and lets only the plugin named by the kind's prefix write it, so no other plugin can make either.
- The default pick is written only for a `session` event with actor `user` and no `origin` (not a fork, a feed or a plugin's session), and only for a workspace that exists; it gives a new chat what the user already saved, nothing a plugin chose.
- A section never carries what decides code on the host: sandbox limits are a fixed, checked list (`limits.ts`); `runArgs`, `envFile`, `podman`,
  `nft`, `nsenter`, `workdir`, `mountDir`, `gpuDevice` and every `handEdit` field are refused by name. `gpus: "all"` only switches on the
  device the operator set in `gpuDevice` (a CDI name; empty means no workspace can ask for a GPU): a workspace never names a device, and a
  GPU is access to host hardware, so a managed kernel refuses the key. Mounts and repos are `root:path` and go through the same
  realpath checks as when picked in a chat. In a managed kernel limits only go down and `image`, `env`, `network` are refused.
- `egress_allow` in a chat with a workspace saves the approved domain into that workspace (`workspace.amend`, which changes only the calling plugin's own section and only for in-process callers), so it is allowed for every chat using it, not for all chats; the approval card is the same. Without a workspace it adds to the global list.
- A workspace can add egress domains without the approval card `egress_allow` shows, because it is saved by the user in the panel. Code with the
  API token can therefore also add them (the same trust as any config write; K-3/K-21 fixes keep it out of reach of plugin and model text).
- Per-chat proxy credential: HMAC of the session id under a key made at kernel start, stored only as sha256 in `overlay.json` (0600), sent by the
  container on every request. It reaches the container as `--env=HTTP_PROXY` (no value) with the value in the environment of the `podman`
  process, so it is not in `podman run`'s arguments (`/proc/<pid>/cmdline` is readable by other local users; `/proc/<pid>/environ` is
  not). It is still visible to code in that container, and to `podman inspect` and processes of the same user (the token only adds that chat's
  workspace domains). Unknown or missing credentials get the base allowlist.

## Open gaps

- [ ] Scoped UI API and plugin-scoped tokens (UI token above). Until then, a malicious UI module
      can approve its own plugin's folder requests.
- [ ] Runtime folder requests (`fs.request` with an approval card, or a kernel file broker) instead
      of approve-then-restart.
- [x] Network for confined plugins with `net`: proxy over a Unix socket bound into the sandbox, own
      network namespace for every confined plugin and host (finding K). Open: a transparent proxy for a
      plugin that cannot use proxy variables (pasta, nft redirect, SNI check).
- [ ] seccomp filter and cgroup limits for confined plugins (`systemd-run --user --scope` around
      bwrap).
- [ ] Confinement backends for macOS (Seatbelt) and Windows.
- [x] Plugin hosts under bwrap as well (Node `--permission` alone is not a boundary); selective
      `/etc`, no nested user namespaces, strict refuses without them.
- [ ] D-Bus for hosts (notify-desktop popups) through a filtering proxy (`xdg-dbus-proxy`), never the
      session bus itself: it reaches systemd's `StartTransientUnit`.
- [x] `capabilities.undeclared: "deny"` by default (a plugin without a declaration fails to load);
      trusted folders match exactly, not nested; `plugins.confine.require` (process, strict).
- [x] Untrusted fence: the tag carries a hash of the body, so the body cannot close it.
- [ ] Untrusted fence by default for tool results that carry outside text (`bash`, `run_code`
      output of web pages is not fenced; plugins opt in with `untrusted()`).
- [x] Authentication for reads; `/hello` no longer hands out the token (sign-in link + cookie).
- [x] Kernel-only `approval` events, kernel-stamped actors and `origin`, `k.approvals.grant`.
- [x] Egress proxy: loopback needs `host:port`; the harness's own ports are always refused.
- [x] `PUT /config/env` allowlist; hand-edit-only settings; `assets()` containment.
- [x] Sandbox data folders (sandbox-podman `mountRoots`) never mount the harness data dir, a folder
      holding it, or the config file, whatever the roots allow (a root `~` used to hand the model
      `api-token` and every API key, read-only); folders inside the data dir cannot be listed.
- [ ] API on a Unix socket (0600, `$XDG_RUNTIME_DIR`) with a TCP shim for the browser, so other
      local users cannot even reach `/hello`. The socket exists (`serve.ts --socket`,
      `HARNESS_SOCKET`; no TCP port then); the shim is the multi-user gateway (docs/MULTIUSER.md).
- [ ] A separate admin credential for `/config/*`; useful only once browser modules are isolated
      (UI token above): today they share the page's origin and would hold it too.
- [x] Session scoping for `log.*`, `events.emit`, `tools.dispatch`, `context.collect`,
      `llm.complete` and service methods; `serviceMethods` allowlist for out-of-process callers;
      `inspect` for kernel-wide reads; no kernel object for policies, tools or plugin routes.
- [x] Session scope survives restarts (log-derived reach, user choices in
      `state/session-grants.json`); sandbox-console names the chat in the URL and needs no `"all"`;
      `"list"`, subscribed-kind reads and per-session operator grants.
- [ ] Routes that take a session only in the JSON body do not point the plugin at it (by design:
      clients put the session in the URL).
