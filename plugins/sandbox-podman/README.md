# sandbox-podman
One rootless Podman container per session as the service `sandbox` (contract: `docs/SANDBOX_CONTRACT.md`). The only isolation boundary for model-written code.

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `sandbox` | `health, exec, writeFiles, readFile, workspacePath, reset, destroy, cloneWorkspace, cleanupStale, stop, snapshot` — see SANDBOX_CONTRACT.md |
| uses (service, optional) | `egress` | `egress.network(session)` → `{network:'none', args, env, start, ready}` (extra run args, proxy env, helper started with `exec -d`, readiness probe); without it (or `SANDBOX_NETWORK=none`) the container has **no network** |
| lifecycle | `session.deleted` | destroys container + workspace |
| | `session.forked` | copies the parent's current workspace to the child |
| onStop | | kills and removes this process's containers |
| routes / tools / policies / context / events | – | |
| env / config | `SANDBOX_PODMAN` (podman), `SANDBOX_IMAGE` (localhost/chat-sandbox:latest), `SANDBOX_DIR` (`<home>/workspaces`), `SANDBOX_MEMORY` (2g), `SANDBOX_CPUS` (2), `SANDBOX_PIDS` (512), `SANDBOX_NETWORK` (auto\|none\|egress), `SANDBOX_USERNS` (keep-id; empty disables), `SANDBOX_USER` (uid:gid inside the container; default your own uid:gid, never root), `SANDBOX_INIT` (tini \| podman \| none: `podman` uses `podman --init`, so the image needs no tini), `SANDBOX_TIMEOUT_MS` (60000), `SANDBOX_MAX_TIMEOUT_MS` (600000), `SANDBOX_MAX_OUTPUT` (65536/stream), `SANDBOX_MAX_DIR_MB` (500), `SANDBOX_IDLE_MIN` (30) | plugin config (`plugins.config["sandbox-podman"]`) overrides env |
| files | `<SANDBOX_DIR>/<session>/` | the workspace, mounted at `/work` |
| processes | `podman run/exec/exec -d/kill/rm/ps/image` (containers carry label `chatsbx.owner=<kernel pid>`; startup cleanup only removes containers of dead owners) | container name `chatsbx-<session>` |

Build the image first: `npm run sandbox:build`. To reuse a local image instead of pulling `docker.io/library/node:22-bookworm-slim`:

    SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=none npm run sandbox:build   # no downloads at all
    SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=pip,npm npm run sandbox:build # install only those layers
    npm run sandbox:check -- localhost/some-image                                        # lists what the image has / lacks

or skip the build and point the plugin at an image directly: `SANDBOX_IMAGE=localhost/some-image` (it must contain bash, python3, node ≥ 20, `sleep`, tini or `SANDBOX_INIT=podman`, and `/opt/sandbox/bundle-react.mjs` + `/node_modules/{react,esbuild}` for the `react` language). Images with an ENTRYPOINT (e.g. NVIDIA) are fine: it is reset with `--entrypoint=`. With egress enabled the image also needs `python3`. `SANDBOX_NETWORK=auto` uses the egress service if `sandbox-egress` is enabled, else `none` (with a warning in `health()`).

## Example
```bash
SANDBOX_IMAGE=localhost/omp:v6 SANDBOX_INIT=podman npm start     # use an existing image, no tini needed
podman ps --filter name=chatsbx-                                 # one container per session
```
```js
await k.services.get("sandbox").exec({ session: "s1", argv: ["bash", "-c", "echo hi > a.txt"] })   // files: [{path:"a.txt",...}]
```
