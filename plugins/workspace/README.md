# workspace

Named workspaces: the data folders, git repos, sandbox limits, file rules, extra egress domains
and plugin switches you would otherwise set up in every new chat, saved once and picked per chat.
The plugin does not write other plugins' events (a plugin's `<plugin>.*` events are its own, K-6).
Each managed plugin registers a **section** and reads its layer through service `workspace`.

## Interfaces

| what | details |
|---|---|
| provides (service) | `workspace` (`WorkspaceService` in `sdk/services.ts`, in process only: no `serviceMethods`): `register(plugin, {version, normalize, snapshot?, label?})` → `{ok, reason?}` (refused when the plugin's version is outside `SUPPORTED` in `index.ts`), `resolve(session, plugin)` → `{id, since, value}` or `null`, `onChange(fn)`, `amend(session, change)` (the caller's own section of the chat's workspace; `null` when the chat has none; service version 1.1.0) |
| events | `workspace.select`: `{workspace: id \| null}`; only a saved id is accepted. Written by the UI (actor `user`) or, for the default workspace, by this plugin (actor and `origin` `workspace`); only those two count. Subscribes `session` (new chats, see "Default for new chats") |
| routes | `GET /api/workspace/workspaces` → `{workspaces: [{id, title, updated, sections}], plugins: [{plugin, version, label, ok, reason?}], supported}` · `PUT /api/workspace/workspaces/:id` `{title?, sections}` (every registered section is checked by its plugin) · `DELETE /api/workspace/workspaces/:id` · `POST /api/workspace/workspaces/:id/from-session/:sid` (what the chat uses now) · `GET /api/workspace/sessions/:id` → `{workspace, since}` · `GET /api/workspace/default` → `{workspace}` · `PUT /api/workspace/default` `{workspace: id \| null}`; `GET .../workspaces` also returns `default` |
| contributes | `ui.panel` `workspace` (pick, the default for new chats, edit each workspace as collapsible JSON, save the chat as a workspace; redraws when the chat picks one) · `ui.command` `/workspace [id\|none]` · `assets:ui` |
| files | `<home>/plugins/workspace/workspaces.json` (workspaces and the `default` id; mode 0600, written atomically; a file that does not parse is kept as `.bad`) |
| tools / policies / context | – (the model cannot read or change workspaces) |

## Sections

| plugin (version) | section | effect |
|---|---|---|
| sandbox-podman (≥1.3) | `{mounts: [{root, path, as?}], limits: {...}}`, see "Limits" below | data folders and limits of the chat's container. Never overridable: `runArgs`, `envFile`, `podman`, `workdir`, `mountDir`, `gpuDevice`, anything `handEdit`. In a managed kernel limits only go down and `image`, `env`, `network`, `gpus` are refused |
| sandbox-files (≥1.1) | `{default?, rules: [{path, access, approve?}]}` | access rules |
| sandbox-git (≥0.2) | `{repos: [{root, path, name?, branch?, depth?}]}` | imported when the chat picks the workspace (again: fetched); one `sandbox-git.workspace` line says what arrived and what failed |
| sandbox-egress (≥3.2) | `{allow: [domain]}` | domains allowed on top of the global allowlist for chats that use the workspace (see below) |
| agent-loop (≥1.1) | `{disabled: [plugin], disabledToolsets?: [..]}` | the chat's plugin and toolset switches |

## Limits (sandbox-podman section)

| key | unit / values | effect |
|---|---|---|
| `cpus`, `memory`, `pids` | `"8"`, `"32g"`, 16-100000 | `--cpus`, `--memory` (swap = memory), `--pids-limit` |
| `timeoutMs`, `maxTimeoutMs` | ms, up to 24 h | default and ceiling of one command |
| `maxDirMB` | MB | the chat's `/work` may not be bigger when a command starts (a check, not a quota) |
| `shmMB` | 16-262144 | `/dev/shm` (`--shm-size`; podman's default is 64 MB, too small for PyTorch dataloader workers) |
| `tmpMB` | 16-1048576 | size of the `/tmp` tmpfs (the global `tmpfs` setting with its `size=` replaced; counts toward `memory`) |
| `maxFileMB` | 1-1048576 | largest single file a process can write (`ulimit fsize`, 1024 by default) |
| `nofile` | 64-1048576 | open files per process (`ulimit nofile`, 1024 by default; the host's hard limit still applies) |
| `idleMin` | 1-10080 | minutes without a command before the container is stopped (a stop ends background jobs) |
| `maxOutputKB`, `maxReadMB` | 1-8192, 1-2048 | stdout/stderr kept per command (64 by default), largest file read back out of the sandbox (20) |
| `gpus` | `"all"` \| `"none"` | `"all"` passes the operator's `gpuDevice` (`--device=nvidia.com/gpu=all` by default, a CDI device; set it empty to forbid GPUs); the workspace cannot name a device |
| `network`, `image`, `env` | as in the plugin | `image` is a local image name; `env` may not set proxy variables |

A change to a `podman run` argument (`cpus`, `memory`, `pids`, `network`, `image`, `env`, `shmMB`,
`tmpMB`, `maxFileMB`, `nofile`, `gpus`) restarts the chat's container at its next use (files stay).
The others apply to the running container, so a background job survives editing them.

Example, a workspace for computation:

```json
{"sandbox-podman": {"limits": {"cpus": "8", "memory": "32g", "pids": 4096, "shmMB": 8192,
  "tmpMB": 8192, "maxFileMB": 51200, "nofile": 65536, "idleMin": 720, "timeoutMs": 3600000,
  "maxTimeoutMs": 14400000, "maxOutputKB": 512, "gpus": "all", "image": "localhost/chat-sandbox-cuda:latest"}}}
```

## Which layer wins

Global plugin config, then the chat's workspace section, then the chat's own event
(`sandbox-podman.mounts`, `sandbox-files.rules`, `agent-loop.plugins`) when it is **newer than the
chat's last `workspace.select`** (`layer()` in `sdk/workspace.ts`). A chat that changes nothing
follows its workspace live; picking the workspace again resets the chat; a fork follows its
parent's pick; a deleted or invalid workspace falls back to the global config.

## Default for new chats

`PUT /api/workspace/default {"workspace": "lm-scorer"}` (or the "New chats start with" row in the
panel) makes every **new chat the user starts** begin with that workspace. The plugin listens to the
kernel's `session` event and appends an ordinary `workspace.select` to the new chat, so the chat can
pick another workspace or none, and its own later events still win (see "Which layer wins"). Not
affected: chats that already exist, forks (they follow their parent), imports, feed chats, and chats
made by the system or another plugin (sub-agents, schedulers). Clear it with `{"workspace": null}`;
deleting the workspace clears it too.

## Egress

With the workspace plugin on, sandbox-egress gives every chat's container its own proxy credential
(`HTTP(S)_PROXY=http://s:<token>@host:port`, token = HMAC of the session id under a key made at
kernel start). sandbox-podman gives it to the container as `--env=HTTP_PROXY` with the value in
the `podman` process's own environment, not in its arguments, so it is not in `/proc/<pid>/cmdline`. The proxy checks it on **every** request (plain HTTP) or `CONNECT` (HTTPS; after that
it only pipes bytes), looks up `sha256(token)` in `<home>/plugins/sandbox-egress/overlay.json` and
allows the base allowlist plus that chat's domains. A missing credential gets the base list and,
when an overlay is in use, `407` with a Basic challenge for clients that send credentials only
when asked; an unknown or wrong one gets `403`.

`egress_allow` (still APPROVE tier) is per workspace: in a chat that uses a workspace the approved
domain is saved in that workspace's `sandbox-egress` section, so every chat using it can reach it
at once and chats without it cannot; in a chat without a workspace it adds to the global list, as
before. `egress_list` shows the global list plus the chat's workspace domains. The plugin calls
`workspace.amend(session, change)` for this: it changes only the calling plugin's own section.

## Not supported

A shared `/work` folder (workspaces share settings, not files) and changing `plugins.enabled`
(that is kernel-wide and needs a restart; the per-chat switches are the plugin switches above).
