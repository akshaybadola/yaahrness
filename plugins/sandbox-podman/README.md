# sandbox-podman
One rootless Podman container per session as the service `sandbox` (contract: `docs/SANDBOX_CONTRACT.md`). The only isolation boundary for model-written code.

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `sandbox` | `health, exec, writeFiles, readFile, workspacePath, reset, destroy, cloneWorkspace, cleanupStale, stop, snapshot` — see SANDBOX_CONTRACT.md |
| uses (service, optional) | `egress` | `egress.network(session)` → `{network, env}`; without it (or `SANDBOX_NETWORK=none`) the container has **no network** |
| lifecycle | `session.deleted` | destroys container + workspace |
| | `session.forked` | copies the parent's current workspace to the child |
| onStop | | kills and removes this process's containers |
| routes / tools / policies / context / events | – | |
| env / config | `SANDBOX_PODMAN` (podman), `SANDBOX_IMAGE` (localhost/chat-sandbox:latest), `SANDBOX_DIR` (`<home>/workspaces`), `SANDBOX_MEMORY` (2g), `SANDBOX_CPUS` (2), `SANDBOX_PIDS` (512), `SANDBOX_NETWORK` (auto\|none\|egress), `SANDBOX_USERNS` (keep-id; empty disables), `SANDBOX_INIT` (tini \| podman \| none: `podman` uses `podman --init`, so the image needs no tini), `SANDBOX_TIMEOUT_MS` (60000), `SANDBOX_MAX_TIMEOUT_MS` (600000), `SANDBOX_MAX_OUTPUT` (65536/stream), `SANDBOX_MAX_DIR_MB` (500), `SANDBOX_IDLE_MIN` (30) | plugin config (`plugins.config["sandbox-podman"]`) overrides env |
| files | `<SANDBOX_DIR>/<session>/` | the workspace, mounted at `/work` |
| processes | `podman run/exec/kill/rm/ps/network/image` | container name `chatsbx-<session>` |

Build the image first: `npm run sandbox:build`. To reuse a local image instead of pulling `docker.io/library/node:22-bookworm-slim`:

    SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=none npm run sandbox:build   # no downloads at all
    SANDBOX_BASE_IMAGE=localhost/some-image SANDBOX_INSTALL=pip,npm npm run sandbox:build # install only those layers
    npm run sandbox:check -- localhost/some-image                                        # lists what the image has / lacks

or skip the build and point the plugin at an image directly: `SANDBOX_IMAGE=localhost/some-image` (it must contain bash, python3, node ≥ 20, `sleep`, tini or `SANDBOX_INIT=podman`, and `/opt/sandbox/bundle-react.mjs` + `/node_modules/{react,esbuild}` for the `react` language). The egress proxy container uses the same image. `SANDBOX_NETWORK=auto` uses the egress proxy if `sandbox-egress` is enabled, else `none` (with a warning in `health()`).
