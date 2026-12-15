# sandbox-podman
A `sandbox` backend (contract: `docs/SANDBOX_CONTRACT.md`) on rootless Podman: one container per session. The only isolation boundary for model-written code. Files go in and out through `podman exec`; nothing on the host writes into the sandbox.

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `sandbox` | `capabilities, health, exec, writeFile, readFile, listFiles, reset, destroy, fork` (the contract) + `cleanupStale, stop, volumeName, hostDir`, `busy()` (commands running and terminals open, for a managed kernel's `GET /managed/busy`) |
| uses (service, optional) | `slots` | limits on running sandboxes (plugins/slots, `limits.sandbox`). Before `podman run` the engine takes a slot (`acquire('sandbox', session, {label: chat title})`); it gives it back whenever the container stops: idle stop, release (archive, Stop that sandbox), reset, destroy, Restart sandbox, kernel stop, a failed start. When none is free the call fails with `Sandbox not started: sandbox in use by chat "‹title›" (N at a time)` (status 409; `the machine's N sandboxes are all in use` for a machine-wide refusal), no container starts, and the chat gets a `sandbox-podman.busy` event. Without the service there is no limit |
| uses (service, optional) | `egress` | `egress.proxy()` → `{host, addr, port, env}`; this backend confines the container to it (pasta + nftables via nsenter, `firewall.ts`) and kills the container if that fails. The proxy variables are given as `--env=NAME` with the value in the `podman` process's environment (the URL can carry a per-chat credential, and command lines are readable by other local users) Without it (or `SANDBOX_NETWORK=none`) the container has **no network** |
| lifecycle | `session.deleted` | destroys container + workspace |
| | `session.archived` | stops the container, keeps the workspace (`engine.release`) |
| | `session.forked` | copies the parent's current workspace to the child |
| onStop | | kills and removes this process's containers |
| user events | `sandbox-podman.mounts` | per-session read-only data folders `{mounts: [{root, path, as?}]}` (latest wins). `root` names an entry of the `mountRoots` setting; `path` is relative to it (realpath must stay inside: no `..`, no symlink escapes). The harness data dir, any folder holding it, and the config file are never mounted, even under a root such as `~` (`refusedFolder` in sdk/roots.ts; the picker shows the reason, a root holding them is logged at start). Mounted at `<mountDir>/<as>:ro` (default `/data/<last path part>`, or `/data/<root name>` for a whole root); when the list changes the container is restarted on its next use (workspace files stay, processes do not). With data folders and `mountLabel: disable` (default) the container gets `--security-opt=label=disable`, so host files are never relabelled |
| routes | `GET /api/sandbox-podman/sessions/:id/mounts` | `{dir, roots: [names], mounts: [{root, path, as, ok, error?}]}` |
| | `POST /api/sandbox-podman/sessions/:id/release` | "Stop that sandbox": stop that chat's container, keep its files, free its slot → `{ok}` |
| log kinds | `sandbox-podman.busy` | `{scope: 'user'\|'machine', limit, holders: [{session, title}]}` in the chat whose sandbox was refused (holders only for this user's own chats) |
| contributes | `ui.renderer` | `{kind: 'sandbox-podman.busy', module: 'busy.ts', merge: true}`: the refusal as a card with **Stop that sandbox** and **Open chat** per holder (repeated refusals merge into one card). `assets:ui` serves `ui/*` |
| | `GET /api/sandbox-podman/roots/:root?path=` | sub-folders of a root, for picking one: `{root, path, dirs}` |
| context | `sandbox-podman.mounts` | lists the session's data folders (empty when none) |
| workspaces | optional service `workspace` | registers section `sandbox-podman` (`mounts`, `limits`; `limits.ts`): the chat's mounts and limits come from its workspace unless its own `sandbox-podman.mounts` event is newer than the pick. A change to either restarts the container at its next use. See plugins/workspace/README.md |
| tools / policies | – | |
| config (shell variable) | Each option is a key of `plugins.config["sandbox-podman"]`, shown under Settings → Config → Sandbox in groups (each with its path and shell variable); the variable in front overrides it from the shell (default < config file < shell). **Limits and timeouts:** `SANDBOX_MEMORY` (2g), `SANDBOX_CPUS` (2), `SANDBOX_PIDS` (512), `SANDBOX_TIMEOUT_MS` (60000), `SANDBOX_MAX_TIMEOUT_MS` (600000), `SANDBOX_IDLE_MIN` (30 minutes; the key `idleMs` is in ms), `SANDBOX_MAX_OUTPUT` (65536/stream), `SANDBOX_MAX_READ_MB` (20, key `maxReadMB`), `SANDBOX_MAX_DIR_MB` (500, key `maxDirMB`). **Workspace:** `SANDBOX_WORKDIR` (/work), `SANDBOX_WORKSPACE` (volume \| bind \| image), `SANDBOX_DIR` (`baseDir`, `<home>/workspaces`, for bind), `SANDBOX_VOLUME_OPTS` (e.g. `U`, `Z`), `SANDBOX_TRACK_FILES` (1). **Data folders:** `mountRoots: [{name, path}]` (no shell variable; `~` expanded), `SANDBOX_MOUNT_DIR` (/data), `SANDBOX_MOUNT_LABEL` (disable \| keep). **Network:** `SANDBOX_NETWORK` (auto\|none\|egress), `SANDBOX_EGRESS_NETWORK` (pasta), `SANDBOX_NSENTER`, `SANDBOX_NFT`. **Podman:** `SANDBOX_PODMAN` (podman), `SANDBOX_IMAGE` (localhost/chat-sandbox:latest), `SANDBOX_INIT` (tini \| podman \| none), `SANDBOX_USER` (default: the image's USER), `SANDBOX_USERNS` (default none), `SANDBOX_READ_ONLY` (1), `SANDBOX_TMPFS` (`/tmp:rw,size=256m`; empty disables), `SANDBOX_RUN_ARGS` (extra `podman run` args, JSON array or words), `env: {KEY: value}` (no shell variable), `SANDBOX_ENV_FILE` (`envFile`; `<home>/sandbox.env` is no longer picked up by itself: `npm run config:migrate` moves it into `env`), `SANDBOX_PTY` (1). **Image build:** `SANDBOX_BASE_IMAGE`/`SANDBOX_INSTALL` (`build.baseImage`/`build.install`, `npm run sandbox:build` only). **GPU:** `SANDBOX_GPU_DEVICE` (`gpuDevice`, `nvidia.com/gpu=all`, a CDI device from `nvidia-ctk cdi generate`; empty forbids GPUs): the device a workspace's `limits.gpus: "all"` passes. `podman`, `nsenter`, `nft`, `runArgs`, `envFile`, `gpuDevice` and `baseDir` are set only by editing the config file: the settings API refuses them | | `spawn(session, argv)` (long-lived `podman exec -i` with pipes, see SANDBOX_CONTRACT.md); the plugin reads no environment of its own: the kernel hands it the config with the shell applied. `SANDBOX_BASE_IMAGE`/`SANDBOX_INSTALL` are `build.baseImage`/`build.install` (`npm run sandbox:build` only). Most config fields apply without a kernel restart (marked `live` / `sandbox restart` in Settings); `sandbox restart` ones reach running chats after **Restart sandbox** (`restartAll()`) |
| files | volume `chatsbx-ws-<session>` (or `<SANDBOX_DIR>/<session>/` with bind) | the workspace, mounted at the workdir |
| processes | `podman run/exec/exec -i/kill/rm/ps/inspect/image/volume`, `nsenter … nft` with egress (containers carry label `chatsbx.owner=<kernel pid>`; startup cleanup only removes containers of dead owners, so one user's kernel never removes another's; with `tenant` set (the multi-user gateway's generated config, hand-edit) also `chatsbx.user=<name>`, so the operator can list a user's containers: `podman ps --filter label=chatsbx.user=alice`) | container name `chatsbx-<session>` |

Build the image first: `npm run sandbox:build`. To reuse a local image instead of pulling `docker.io/library/node:22-bookworm-slim`:

    SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=none npm run sandbox:build   # no downloads at all
    SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=pip,npm npm run sandbox:build # install only those layers
    npm run sandbox:check -- localhost/some-image                                        # lists what the image has / lacks

or skip the build and point the plugin at an image directly: `SANDBOX_IMAGE=localhost/some-image` (it must contain bash, python3, node ≥ 20, `sleep`, tini or `SANDBOX_INIT=podman`, and `/opt/sandbox/bundle-react.mjs` + `/node_modules/{react,esbuild}` for the `react` language). Images with an ENTRYPOINT (e.g. NVIDIA) are fine: it is reset with `--entrypoint=`. With egress enabled the host needs `nsenter` and `nft`; the image needs nothing extra. `SANDBOX_NETWORK=auto` uses the egress service if `sandbox-egress` is enabled, else `none` (with a warning in `health()`).

## Terminals (sandbox console)

`npm run pty:install` adds node-pty (optional dependency, built locally, never vendored; offline: `npm_config_nodedir=<node prefix> npm run pty:install`). With it, `capabilities().console` is `pty` and `pty(session, {argv, cols, rows})` opens `podman exec -it --detach-keys= -e TERM=xterm-256color` in the session's container; `kill()` ends the shell's whole session inside the container (needs `pkill`, from procps, or falls back to `kill -- -pid`). Without node-pty, or with `SANDBOX_PTY=0`, it reports `exec` and the console uses commands. Terminal tools in the image: `SANDBOX_INSTALL` `term` (vim, tmux, htop; part of `all`).

## Example
```bash
# your own image: workspace at /work, home at /home/agent kept in a second volume, environment from a file
cp sandbox/sandbox.env.example harness-data/sandbox.env      # edit HOME, PATH, pip/npm paths
SANDBOX_ENV_FILE=harness-data/sandbox.env SANDBOX_IMAGE=localhost/omp:v6 SANDBOX_INIT=podman SANDBOX_READ_ONLY=0 \
  SANDBOX_RUN_ARGS='["--volume=omp-home:/home/agent"]' npm start
podman ps --filter name=chatsbx-                                 # one container per session
```
```js
const sb = k.services.get("sandbox")
await sb.writeFile("s1", "a.py", "print('hi')")
await sb.exec({ session: "s1", argv: ["python3", "a.py"] })      // stdout "hi\n"
```
