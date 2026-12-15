# workspace

Named workspaces: the data folders, git repos, sandbox limits, file rules, extra egress domains
and plugin switches you would otherwise set up in every new chat, saved once and picked per chat.
The plugin does not write other plugins' events (a plugin's `<plugin>.*` events are its own, K-6).
Each managed plugin registers a **section** and reads its layer through service `workspace`.

## Interfaces

| what | details |
|---|---|
| provides (service) | `workspace` (`WorkspaceService` in `sdk/services.ts`, in process only: no `serviceMethods`): `register(plugin, {version, normalize, snapshot?, label?})` → `{ok, reason?}` (refused when the plugin's version is outside `SUPPORTED` in `index.ts`), `resolve(session, plugin)` → `{id, since, value}` or `null`, `onChange(fn)` |
| events | `workspace.select` (user, from the UI): `{workspace: id \| null}`; only a saved id is accepted. Only an event with actor `user` and no `origin` counts |
| routes | `GET /api/workspace/workspaces` → `{workspaces: [{id, title, updated, sections}], plugins: [{plugin, version, label, ok, reason?}], supported}` · `PUT /api/workspace/workspaces/:id` `{title?, sections}` (every registered section is checked by its plugin) · `DELETE /api/workspace/workspaces/:id` · `POST /api/workspace/workspaces/:id/from-session/:sid` (what the chat uses now) · `GET /api/workspace/sessions/:id` → `{workspace, since}` |
| contributes | `ui.panel` `workspace` (pick, edit as JSON, save the chat as a workspace) · `ui.command` `/workspace [id\|none]` · `assets:ui` |
| files | `<home>/plugins/workspace/workspaces.json` (mode 0600, written atomically; a file that does not parse is kept as `.bad`) |
| tools / policies / context | – (the model cannot read or change workspaces) |

## Sections

| plugin (version) | section | effect |
|---|---|---|
| sandbox-podman (≥1.2) | `{mounts: [{root, path, as?}], limits: {memory, cpus, pids, timeoutMs, maxTimeoutMs, maxDirMB, network, image, env}}` | data folders and limits of the chat's container; a change restarts it at its next use (files stay). Never overridable: `runArgs`, `envFile`, `podman`, `workdir`, `mountDir`, anything `handEdit`. In a managed kernel limits only go down and `image`, `env`, `network` are refused |
| sandbox-files (≥1.1) | `{default?, rules: [{path, access, approve?}]}` | access rules |
| sandbox-git (≥0.2) | `{repos: [{root, path, name?, branch?, depth?}]}` | imported when the chat picks the workspace (again: fetched); one `sandbox-git.workspace` line says what arrived and what failed |
| sandbox-egress (≥3.1) | `{allow: [domain]}` | domains added to the global allowlist for this chat's connections (see below) |
| agent-loop (≥1.1) | `{disabled: [plugin], disabledToolsets?: [..]}` | the chat's plugin and toolset switches |

## Which layer wins

Global plugin config, then the chat's workspace section, then the chat's own event
(`sandbox-podman.mounts`, `sandbox-files.rules`, `agent-loop.plugins`) when it is **newer than the
chat's last `workspace.select`** (`layer()` in `sdk/workspace.ts`). A chat that changes nothing
follows its workspace live; picking the workspace again resets the chat; a fork follows its
parent's pick; a deleted or invalid workspace falls back to the global config.

## Egress

With the workspace plugin on, sandbox-egress gives every chat's container its own proxy credential
(`HTTP(S)_PROXY=http://s:<token>@host:port`, token = HMAC of the session id under a key made at
kernel start). The proxy checks it on **every** request (plain HTTP) or `CONNECT` (HTTPS; after that
it only pipes bytes), looks up `sha256(token)` in `<home>/plugins/sandbox-egress/overlay.json` and
allows the base allowlist plus that chat's domains. A missing credential gets the base list and,
when an overlay is in use, `407` with a Basic challenge for clients that send credentials only
when asked; an unknown or wrong one gets `403`. `egress_allow` still adds to the global list.

## Not supported

A shared `/work` folder (workspaces share settings, not files) and changing `plugins.enabled`
(that is kernel-wide and needs a restart; the per-chat switches are the plugin switches above).
