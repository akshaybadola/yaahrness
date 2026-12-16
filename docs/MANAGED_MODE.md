# Managed mode: running a kernel under a supervisor

A kernel can run for one user under a supervisor: a login gateway, a process manager, or anything else that
starts kernels and owns their configuration. In managed mode the user drives their own chats, tools, sandboxes
and approvals, and the operator keeps everything that decides what runs on the host.

The harness ships the kernel side only. A supervisor is not part of this repository; this page is the contract
one has to meet.

## Turning it on

Put `managed: true` in the kernel's config file. It is a hand-edit option: no route writes it and no shell
variable sets it. The supervisor generates the config file and starts the kernel:

```bash
node kernel/serve.ts --socket /run/user/1000/harness/alice.sock    # or HARNESS_SOCKET=…
curl --unix-socket /run/user/1000/harness/alice.sock http://localhost/api/hello
```

With `--socket` the kernel listens on a unix socket (mode 0600) and opens no TCP port, so only the supervisor
reaches it.

## What a managed kernel refuses

Routes (answer 403):

| Off | Why |
|---|---|
| every write under `/config` (settings, plugins on/off, folder approvals, locations, restarts) | the configuration is the operator's |
| `GET /logs`, `POST /logs/level` | kernel logs name hosts, paths and other plugins' activity |
| `DELETE /plugins/:id/session-grants/:session` | plugin grants are the operator's |

`GET /config` stays readable (secrets masked) and reports `managed: true`; Settings in the UI is read-only.

Options: the kernel refuses to start, naming each problem, with anything that raises a plugin's privileges:
`plugins.grants`; `plugins.trusted` naming anything but its own `plugins/`; `plugins.runtime: "inproc"` for a
plugin outside it; `capabilities.mode` other than `enforce`; `capabilities.undeclared` other than `deny`;
`capabilities.netAllowPrivate`; `plugins.hostPermissions: false`; `plugins.confine.mode: "none"`. Extra
`pluginDirs` are allowed, but their plugins never run in-process. A sandbox `baseDir` outside the kernel's data
folder is refused.

Plugins: only plugins whose manifest says `"tenancy": "user"` load. `"operator"` plugins (host folders,
messaging, desktop notifications) and unmarked ones are listed as failed. See `docs/PLUGIN_CONTRACT.md`.

## What a supervisor can ask

`GET /managed/busy` (404 unless managed) says whether stopping the kernel now would cut something off:

```json
{ "busy": true, "why": ["tool bash in \"Fit\""] }
```

It covers tool calls in flight and the optional `busy()` of every service (agent turns, scheduler jobs, sandbox
commands, open terminals). A service that throws or takes over 2 s counts as busy.

## Shared limits: the slots protocol

The `slots` plugin limits concurrent things of a kind, such as running sandboxes. Standalone it keeps the limits
itself (`plugins.config.slots.limits`). With `plugins.config.slots.gateway: {socket, token}` in the generated
config it forwards every call to the supervisor instead, which can enforce per-user and machine-wide caps:

```
POST /slots/acquire   {kind, holder, label?}   -> {ok: true, lease} | {ok: false, busy: [...], limit, scope}
POST /slots/release   {lease}
POST /slots/list      {kind}                   -> [lease, ...]
```

Each request goes over the unix socket with the header `x-slot-token: <token>`. If the supervisor does not
answer, `acquire` fails, so a kernel never runs more sandboxes than it was given.

## What the supervisor is responsible for

- Generating the config file and keeping it out of the user's reach.
- Authenticating users. The kernel checks its API token on every request, over the socket too; whoever holds
  the token acts as the user.
- Removing the user's sandbox containers when it stops their kernel: rootless containers outlive the kernel
  process.
- Anything multi-user: quotas, metering, backups and TLS.
