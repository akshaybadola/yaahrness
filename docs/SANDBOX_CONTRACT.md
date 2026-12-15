# Sandbox service contract (`sandbox`)

A sandbox is anything that can run code and read and write its own files: a local Podman container, a VM, a remote REST or
JSON-RPC service. Any plugin may provide the service `sandbox`; `code-exec` (and any future tool plugin) depends only on
this interface. **The harness never touches the sandbox's filesystem, process ids or network namespaces**: code goes in with
`writeFile` (or `stdin`), results come out with `readFile`. Paths are relative to the backend's `workdir`.

```js
sandbox.capabilities()            → { backend, workdir, network: 'none'|'egress', persistentFiles: bool, mounts?: '/data',
                                      console?: 'pty'|'exec' }
sandbox.health()                  → { ok, backend, problems:[string], warnings:[string], version? }
sandbox.exec({ session, argv:[string], stdin?, env?:{}, cwd?, timeoutMs?, onOutput?({stream,text}), signal? })
                                  → { stdout, stderr, exitCode, timedOut, aborted, truncated, durationMs, files:[{path,size,mime}] }
sandbox.writeFile(session, relPath, data)       // creates parent folders
sandbox.readFile(session, relPath) → { data: Buffer, size, mime }   // throws {status:400|403|404|413}; refuses escapes out of workdir
sandbox.listFiles(session, dir?)  → [{ path, size, mime }]
sandbox.reset(session)            // stop processes, keep files
sandbox.destroy(session)          // stop processes, delete files
sandbox.release?(session)         // stop processes, keep files (archived chats; optional)
sandbox.restartAll?()             // kill every running container, keep files; they start again with
                                  // the current settings on next use (POST /api/config/sandbox/restart)
sandbox.fork(from, to)            // copy a session's files (on session fork)
sandbox.spawn?(session, argv, {env?, cwd?})     // long-lived process with pipes (optional)
                                  → { stdin, stdout, stderr, kill(), exited: Promise<code> }
sandbox.busy?()                   → ['command running in s1', …]   // what would be cut off now (optional;
                                  // a managed kernel's GET /managed/busy)
```
```js
sandbox.pty?(session, {argv, cols, rows, env?, cwd?})   // interactive terminal (only with console: 'pty')
                                  → { id?, write(data), resize(cols, rows), kill(), onData(fn(text)), onExit(fn(code|null)) }
```
**Consoles** (the sandbox-console plugin) accept two methods. `pty`: a terminal with a tty; the
backend sets `TERM=xterm-256color`, output arrives through `onData` (registered after the call: a
backend keeps what came before), `kill()` must end every process the terminal started, and an open
terminal counts as use (no idle stop). `exec` (the default when `console` is absent): one request,
one reply through `exec`; the console keeps cwd and env itself. Docker and other container backends
fit the same contract (`docker exec -it`). Across the plugin pipe the kernel keeps the terminal
(`kernel/remote.ts`: callbacks in, `{id, write, resize, kill}` out) and a Node host rebuilds the
form above, like `spawn`. Terminals are for the user only: no tool exposes them to the agent.

`spawn` is for processes a plugin keeps running and talks to over stdio (a language kernel, a
console helper): no session lock, no timeout, no file tracking; it dies with the sandbox's
processes (reset, release, restartAll). Backends: podman/docker `exec -i`, systemd-run `--pipe`.
Callers may run anywhere. The kernel keeps the process; a remote caller (plugin host or process
plugin) passes callbacks and gets a handle (`kernel/remote.ts` `withRemoteSpawn`):
`spawn(session, argv, {env, cwd, onStdout(bytes), onStderr(bytes), onExit(code)})` →
`{id, write(data), end(), kill()}`. In a Node plugin host `k.services.get('sandbox')` turns that
back into the stream form above (`kernel/host/remote-k.ts` `localSpawn`), so plugin code is the
same in-process and in a host. No backpressure (interactive traffic); the kernel kills a remote
caller's processes when it stops or when a callback fails because the plugin is gone.
Required semantics: per-session isolation; files persist between calls when `persistentFiles` (processes need not);
timeout/abort must stop the work; output is capped (`truncated:true`); `files` in an exec result lists what the command
wrote (may be `[]` if the backend cannot tell). Network: none, unless the backend enforces the `egress` service's proxy.

Egress is a request, not a mechanism. The `egress` service owns the allowlist, the approval flow and a host proxy and
exposes `proxy()` → `{host, addr, port, env}`. A backend that can confine its sandbox to that proxy does so and reports
`network:'egress'`; one that cannot reports `network:'none'`. A remote backend can run its own proxy or firewall.

Out of process (a plugin host or process plugin calling the service) only the methods a backend lists in its manifest's
`serviceMethods.sandbox` are reachable, each with its session checked against the caller's (PLUGIN_CONTRACT.md):
`sandbox-podman` lists `capabilities`, `health`, `exec`, `spawn`, `pty`, `writeFile`, `readFile`, `listFiles`, `reset`;
`destroy`, `fork`, `release`, `restartAll`, `hostDir` stay with in-process callers (the kernel's archive/delete hooks).

Backends: `sandbox-podman` (below) and `tests/fixtures/plugins/sandbox-fake` (in memory, used by the contract test). Docker,
a VM, or a restricted file/command API fit the same contract. A restricted API only limits what the *tool* offers;
anything that can run python/node can shell out.

## `sandbox-podman` specifics
- With the `slots` service (plugins/slots) a container starts only with a slot (`acquire('sandbox', session)`), given back whenever it stops; a refused start
  fails with status 409 and a message naming the chat holding the slot. `tenant` (multi-user generated config) adds `--label=chatsbx.user=<name>`.
- One rootless container per session, `podman run -d --rm --entrypoint= --label=chatsbx.owner=<kernel pid> … tini -- sleep infinity`, commands via `podman exec`.
  Files are written and read with `podman exec -i … sh -c 'cat > "$1"'` and `podman exec … cat` (with a `realpath` check that the file is inside the workdir);
  changed files are listed with `find -printf` (GNU find; without it `files` is `[]`, `SANDBOX_TRACK_FILES=0` turns it off).
- Workspace (`SANDBOX_WORKSPACE`): `volume` (default) a named volume `chatsbx-ws-<session>` at the workdir (podman copies the image's folder content in on first
  use); `bind` a host folder `<SANDBOX_DIR>/<session>` (`:Z` unless `SANDBOX_VOLUME_OPTS` says otherwise); `image` the container's own layer, lost when it stops.
  Fork copies the volume with a one-off `podman run … cp -a`.
- Nothing about the image's layout is hardcoded. `SANDBOX_WORKDIR` (`/work`) is the working folder; the environment comes from the image itself, `plugins.config["sandbox-podman"].env`
  and, if set by hand, an env file (`envFile`/`SANDBOX_ENV_FILE`; see `sandbox/sandbox.env.example`; `<home>/sandbox.env` is no longer picked up by itself: `npm run config:migrate` moves it into `env`);
  `SANDBOX_RUN_ARGS` (JSON array or words) adds `podman run` arguments, e.g. a second volume for the image's home folder or `--gpus=all`.
- Fixed hardening: `--cap-drop=ALL --security-opt=no-new-privileges --pids-limit --memory --memory-swap --cpus --ulimit=fsize,nofile`. Configurable:
  `--read-only` (`SANDBOX_READ_ONLY`, default on), `--tmpfs` (`SANDBOX_TMPFS`, default `/tmp:rw,size=256m`), `--user` (`SANDBOX_USER`, default the image's USER),
  `--userns` (`SANDBOX_USERNS`, default none). Under rootless Podman, root inside the container is your own uid on the host, with no capabilities.
  `keep-id` is no longer needed (nothing on the host writes into the workspace) and breaks the egress firewall (nested user namespace).
- Read-only data folders (`mounts` capability): `createEngine(cfg, {mountsFor})` gets `[{host, as}]` per session (the plugin resolves them from `sandbox-podman.mounts` events against the `mountRoots` setting) and mounts each at `<SANDBOX_MOUNT_DIR>/<as>:ro`. Mounts are fixed at `run`, so a changed list restarts the container on its next use (workspace kept). `SANDBOX_MOUNT_LABEL=disable` (default) adds `--security-opt=label=disable` to containers with mounts instead of relabelling host files (`:Z`).
- Idle containers are stopped after `SANDBOX_IDLE_MIN` (30); leftovers from a previous run are removed at start, but only containers whose owner-label kernel pid is dead.
- Terminals (`console: 'pty'`): node-pty, an optional dependency (`npm run pty:install`; never vendored; `SANDBOX_PTY=0` turns it off), runs `podman exec -it --detach-keys= -e TERM=xterm-256color … sh -c '<record pid>; exec "$@"' <argv>`. `kill()` runs `pkill -HUP -s <pid>` then `-KILL` in the container (the shell's whole session, background jobs included), then signals the podman client. Without node-pty the backend reports `console: 'exec'`.
- **Timeout or Stop kills the whole container** (individual exec'd processes cannot be targeted reliably); it restarts on the next call. Background processes die with it.
- One image: `npm run sandbox:build` → `localhost/chat-sandbox:latest` (Debian, Python 3, Node 22, git, curl, jq, numpy/pandas/matplotlib/scipy/sympy, tsx/esbuild/react).
  Its own `ENV` puts HOME, pip and npm under `/work/.home`, so installs persist with the workspace.

## Network egress (`egress` service, plugin `sandbox-egress`)
```
sandbox (--network=pasta; nft in its netns: output policy drop, only proxy-ip:3128 allowed)
  pip/curl -> HTTP(S)_PROXY=http://host.containers.internal:3128
host: plugins/sandbox-egress/egress_proxy.py on 127.0.0.1:3128 (child of the kernel) -> allowlisted hosts
```
- How sandbox-podman enforces it: egress containers start with podman's rootless network (`SANDBOX_EGRESS_NETWORK`, default `pasta`). Right after
  `podman run`, and before any `exec`, the backend reads `host.containers.internal` from the container's `/etc/hosts` (or uses `SANDBOX_EGRESS_PROXY_ADDR`)
  and writes an nftables ruleset into the container's namespaces from the host (`plugins/sandbox-podman/firewall.ts`):
  `nsenter -t <pid> -U -n --preserve-credentials nft -f -` (`SANDBOX_NSENTER`, `SANDBOX_NFT`). Output and input default to drop; loopback, established traffic and
  `proxy-ip tcp dport 3128` are allowed; IPv6 is covered by the `inet` table. DNS is blocked too: clients send host names to the proxy.
- **Fails closed**: if the pid, the address or the rules cannot be obtained/applied (checked with `nft list table inet sandbox`), the container is killed and
  removed and the tool call fails. A container never runs code with an unfiltered network.
- The container runs with `--cap-drop=ALL --security-opt=no-new-privileges`, so code inside cannot change the rules. The image needs no nft; the host needs
  `nsenter` (util-linux) and `nft`.
- The proxy (`egress_proxy.py`, stdlib asyncio) is one process for all sessions. It allows only allowlisted hosts on ports 80/443, refuses IP literals,
  resolves DNS itself and refuses hosts that resolve to non-global addresses (loopback, RFC1918, link-local/metadata, CGNAT, ULA), and connects to the
  validated address. One request per plain-HTTP connection (no keep-alive host smuggling). It logs ALLOW/DENY lines to the kernel log.
- Service contract: `egress.proxy(session?)` (with the workspace plugin on, the proxy URLs carry that chat's credential `http://s:<token>@host:port`; a backend that rewrites the proxy address must keep the userinfo, see `loopbackNetwork`, and must not put the proxy variables' values in a command line: sandbox-podman passes `--env=NAME` and sets the value in the `podman` process's environment) → `{ host, addr|null, port, env: {HTTP(S)_PROXY…} }` (starts the proxy on first use), `list()`, `add(domain)`,
  `isAllowed(host)`, `health()`. Nothing in it is Podman-specific.
- The allowlist is `harness-data/plugins/sandbox-egress/allow.txt` (default: pypi.org, files.pythonhosted.org, registry.npmjs.org); the proxy reads the same
  file and reloads it on SIGHUP, which the plugin sends after `egress_allow` and when the file is edited by hand. The agent can *request* a domain with the
  `egress_allow` tool, which is `APPROVE` tier: a human must click Approve each time. In a chat that uses a workspace the domain goes to that workspace (plugins/workspace/README.md), not to this file.
- Host notes: neither network reaches the host's loopback by default. pasta (podman ≥ 5.3) maps `host.containers.internal` (169.254.1.2) to the
  host's *external* address, resolved once at start (a laptop that changes network loses it); slirp4netns maps it to the LAN address. With the
  proxy on loopback (the default) and no `SANDBOX_EGRESS_PROXY_ADDR`, the backend (`loopbackNetwork()`) adds `--map-guest-addr none
  --map-host-loopback 169.254.1.2` for pasta (needs pasta ≥ 2024_08_14) or `allow_host_loopback=true` for slirp4netns (host loopback =
  `10.0.2.2`), and the proxy variables and the firewall use that address. The whole host loopback becomes routable from the container's
  namespace, but the firewall allows only that address and the proxy port. pasta options that already map the loopback (`--map-host-loopback`,
  `-U`, `--map-gw`) and an operator-set `SANDBOX_EGRESS_PROXY_ADDR` are kept as they are; otherwise set `SANDBOX_EGRESS_LISTEN` to an address
  the container can reach (and firewall that port from the LAN). The proxy service reports `loopback` (it listens on loopback) and `pinned`.
  No bind mounts or unix sockets are involved, so there are no SELinux labelling issues.
- Residual risks: the allowlist is global (approving a domain opens it for every session) and decisions are no longer attributed to a session. Any local
  user on the host can also use the proxy port. Any allowlisted site that accepts uploads can be used to exfiltrate the workspace; keep the list short and
  secrets out of `/work`.
- Verified with the podman stub, an nsenter stub and the real proxy process; the real-container path is covered by `REAL_PODMAN=1` tests only.

## Example
```js
const sandbox = k.services.get('sandbox')
await sandbox.writeFile('s1', 'main.py', 'print(6*7)')              // lands in <workdir>/main.py, written inside the sandbox
const r = await sandbox.exec({ session: 's1', argv: ['python3', 'main.py'], timeoutMs: 10_000 })
// r.stdout === '42\n', r.exitCode === 0, r.files === []
const f = await sandbox.readFile('s1', 'main.py')                    // { data: <Buffer>, size: 10, mime: 'text/plain' }
await sandbox.reset('s1')                                            // kill the container, keep the files
```
