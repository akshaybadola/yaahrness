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
| Other websites driving the kernel (CSRF, DNS rebinding) | Guard on every request: local `Host` (or `ALLOWED_HOSTS`), matching `Origin`, `Sec-Fetch-Site: cross-site` refused |
| Writes from scripts that cannot read `/hello` | Per-process token (`x-harness-token`), new on every start |
| Sandbox files and blobs rendered as active content | `Content-Security-Policy: sandbox`, `nosniff`; only image mimes echoed for blobs |

Does **not** protect against:

- **Other local processes and users.** `GET /hello` returns the token to any same-origin request,
  and the guard only checks headers a local client sets freely. Anything that can open a TCP
  connection to the port can read sessions and logs (reads need no token) and, after `/hello`, do
  everything the UI can, including writing `harness.env` and restarting the kernel. On a shared
  machine, bind to a private address or put the kernel behind something that authenticates.
- **The network**, if the port is exposed: there is no TLS, and adding a host to `ALLOWED_HOSTS`
  widens the guard. Use an SSH tunnel or a TLS-terminating proxy for remote access.

### UI token

`ctx.api.fetch` (UI_CONTRACT.md) adds the API token to every request, for every plugin's browser
module: renderers, panels, tool cards, toolbar buttons and `ui.command` modules. A
plugin's UI code can therefore call **any** token route: other plugins' routes, `/config`,
`/config/restart`, approvals. `ctx.api.sendMessage` likewise lets any module send a message to
the agent as the user. This holds whatever runtime the plugin's backend uses: a plugin whose
Node code runs in a locked-down host, or whose process runs under bwrap, still ships browser code
with full user rights. Install UI contributions only from plugins you trust as much as the kernel.

Planned: scoped UI API (each plugin's modules get a fetch that only reaches its own routes and an
explicit allowlist), plugin-scoped tokens checked against `capabilities` server-side.

### Plugins

Where a plugin runs is the operator's choice (`plugins.trusted`, `plugins.runtime`; PLUGIN_CONTRACT.md).
`GET /api/hello` reports it per plugin as `mode` and `confinement`.

| Runtime | Filesystem | Network | Environment | `confinement` | Ways around it |
| --- | --- | --- | --- | --- | --- |
| `inproc` | everything the kernel's user can read and write | unrestricted | the kernel's (all secrets) | `none` | none needed: capability checks only record `k` calls (accountability, not security) |
| `host:<group>` | Node `--permission`: read its folder, `node_modules`, data dir, declared `fs.read`; write data dir and `fs.write` | egress proxy by convention (no namespace) | declared secrets only | `node-permission` | Node calls its permission model a seat belt: native addons, an `exec` grant (child processes are not covered), file descriptors opened before the check; ignoring `HTTPS_PROXY` reaches the network directly. Plugins in one group share a process |
| `process`, bwrap | read-only system folders and interpreter, its folder, the SDK, declared `fs.read`, `mounts.ro`; read-write data dir, `fs.write`, `mounts.rw`; private `/tmp`; `$HOME` = data dir | none (own network namespace), unless it declares `net`: then the host network, with the egress proxy by convention | declared secrets only | `bwrap` | with `net`, ignoring the proxy reaches the network directly; kernel exploits; anything mounted is reachable; no seccomp filter or resource limits yet |
| `process`, unconfined | everything the kernel's user can read and write | egress proxy by convention | declared secrets only | `none` (with `why`) | everything: only the environment is limited |

#### bwrap confinement (process plugins)

`kernel/confine.js`. Kernel config `plugins.confine`:

```json
"confine": { "mode": "auto", "plugins": { "my-plugin": "none" }, "ro": ["/opt/conda"], "bwrap": "/usr/bin/bwrap", "python": true }
```

- `mode`: `auto` (default) confines when bwrap works and otherwise runs unconfined with a warning
  and `confinement.why`; `bwrap` fails closed (a process plugin that cannot be confined does not
  start); `none` never confines. `plugins.<id>` overrides it per plugin.
- A manifest with `"confine": "required"` never runs unconfined, whatever the config says.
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
  than asked, and never refused folders, but any browser module holding the token can call it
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
  than the plugin's own data dir. The data dir holds sessions, blobs, `harness.env` and every
  plugin's data.
- A confined plugin writes into the blob store only through the kernel (`blobs.put` /
  `blobs.begin`, capability `blobs`); the blob folder is never mounted.
- Linux only. macOS (Seatbelt, `sandbox-exec`) and Windows (AppContainer, or WSL2 with bwrap) have
  no backend yet: there `auto` runs unconfined and `bwrap` / `"required"` refuse to start.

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

### Model sandbox

Rootless Podman, one container per session, read-only root, no capabilities, resource limits,
workspace in a named volume at `/work`; the host never writes into it. Network none by default;
with `sandbox-egress`, only an allowlist proxy, enforced with nftables (the container is killed if
the rules cannot be applied). See SANDBOX_CONTRACT.md. Not covered: container escapes through
kernel bugs; data the user mounts read-only (`sandbox-podman.mounts`) or imports
(`sandbox-git`) is readable by the model by design.

### Secrets

Credentials live in `harness.env` (mode 0600) and never enter the model's context. Out-of-process
plugins receive only the variables they declare. In-process plugins can read all of them. Browser
code gets secret values masked from `GET /config`, but can overwrite the env file, for example to
point a provider endpoint elsewhere so the key is sent there.

## Open gaps

- [ ] Scoped UI API and plugin-scoped tokens (UI token above). Until then, a malicious UI module
      can approve its own plugin's folder requests.
- [ ] Runtime folder requests (`fs.request` with an approval card, or a kernel file broker) instead
      of approve-then-restart.
- [ ] Network for confined plugins with `net`: proxy over a Unix socket bound into the sandbox, then
      `--unshare-net` for every plugin.
- [ ] seccomp filter and cgroup limits for confined plugins (`systemd-run --user --scope` around
      bwrap).
- [ ] Confinement backends for macOS (Seatbelt) and Windows.
- [ ] Plugin hosts under bwrap as well (Node `--permission` alone is not a boundary).
- [ ] `capabilities.undeclared: "deny"` as the default once every plugin declares its capabilities.
- [ ] Optional authentication for reads and `/hello` when the kernel is not on a single-user machine.
