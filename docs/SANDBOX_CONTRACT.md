# Sandbox service contract (`sandbox`)

Any plugin may provide the service `sandbox`; `code-exec` (and any future tool plugin) depends only on this interface, never on Podman.
Only `sandbox-podman` is implemented. Two other backends fit the same contract: Docker (same CLI shape) and a restricted
file/command API (no code interpreter exposed). A restricted API only limits what the *tool* offers; anything that can run
python/node can shell out, so such a backend is only as strong as the languages it allows.

```js
sandbox.health()                  → { ok, backend, problems:[string], warnings:[string], version? }
sandbox.exec({ session, argv:[string], files?:{name:content}, env?:{}, timeoutMs?, onOutput?({stream,text}), signal? })
                                  → { stdout, stderr, exitCode, timedOut, aborted, truncated, durationMs, files:[{path,size,mime}] }
sandbox.writeFiles(session, files)
sandbox.readFile(session, relPath) → { abs, size, mime }   // throws {status:400|403|404}; must refuse traversal and symlink escapes
sandbox.workspacePath(session)
sandbox.reset(session)            // stop processes, keep files
sandbox.destroy(session)          // stop processes, delete files
sandbox.cloneWorkspace(from, to)  // used on fork
```
Required semantics: per-session isolation; files persist between calls, processes need not; timeout/abort must stop the work;
output is capped (`truncated:true`); no network except what an `egress` service grants.

## `sandbox-podman` specifics
- One rootless container per session, `podman run -d --rm --entrypoint= --label=chatsbx.owner=<kernel pid> … tini -- sleep infinity`, commands via `podman exec`. Workspace `harness-data/workspaces/<session>` is mounted at `/work`; `HOME=/work/.home`
  so `pip install` (PIP_USER) and `npm install -g` persist. Idle containers are stopped after `SANDBOX_IDLE_MIN` (30); leftovers from a previous run are removed at start, but only containers whose owner-label kernel pid is dead.
- Flags: `--network=none` (or the egress network, see below) `--read-only --tmpfs=/tmp --cap-drop=ALL --security-opt=no-new-privileges --pids-limit --memory --memory-swap --cpus --ulimit=fsize,nofile --userns=keep-id --user=<your uid>:<gid> --volume=<ws>:/work:rw,Z`.
- **Timeout or Stop kills the whole container** (individual exec'd processes cannot be targeted reliably); it restarts on the next call. Background processes die with it.
- One image: `npm run sandbox:build` → `localhost/chat-sandbox:latest` (Debian, Python 3, Node 22, git, curl, jq, numpy/pandas/matplotlib/scipy/sympy, tsx/esbuild/react).

## Network egress (`egress` service, plugin `sandbox-egress`)
```
sandbox (--network=pasta; nft in its netns: output policy drop, only proxy-ip:3128 allowed)
  pip/curl -> HTTP(S)_PROXY=http://host.containers.internal:3128
host: plugins/sandbox-egress/egress_proxy.py on 127.0.0.1:3128 (child of the kernel) -> allowlisted hosts
```
- Containers that get egress start with podman's rootless network (`SANDBOX_EGRESS_NETWORK`, default `pasta`). Right after `podman run`, and before any
  `exec`, the engine calls the service's `attach({name, pid, exec})`. It reads `host.containers.internal` from the container's `/etc/hosts` (or uses
  `SANDBOX_EGRESS_PROXY_ADDR`) and writes an nftables ruleset into the container's namespaces from the host:
  `nsenter -t <pid> -U -n --preserve-credentials nft -f -` (`firewall.js`). Output and input default to drop; loopback, established traffic and
  `proxy-ip tcp dport 3128` are allowed; IPv6 is covered by the `inet` table. DNS is blocked too: clients send host names to the proxy.
- **Fails closed**: if the pid, the address or the rules cannot be obtained/applied (checked with `nft list table inet sandbox`), the container is killed and
  removed and the tool call fails. A container never runs code with an unfiltered network.
- The container runs with `--cap-drop=ALL --security-opt=no-new-privileges`, so code inside cannot change the rules. The image needs no nft; the host needs
  `nsenter` (util-linux) and `nft`.
- The proxy (`egress_proxy.py`, stdlib asyncio) is one process for all sessions. It allows only allowlisted hosts on ports 80/443, refuses IP literals,
  resolves DNS itself and refuses hosts that resolve to non-global addresses (loopback, RFC1918, link-local/metadata, CGNAT, ULA), and connects to the
  validated address. One request per plain-HTTP connection (no keep-alive host smuggling). It logs ALLOW/DENY lines to the kernel log.
- Container contract: `egress.network(session)` returns `{ network: <podman --network>, args, env: {HTTP(S)_PROXY…}, start: [argv…] (podman exec -d),
  ready: argv|null (polled until exit 0), attach?: async ({name, pid, exec}) }`. The engine consumes it generically.
- The allowlist is `harness-data/plugins/sandbox-egress/allow.txt` (default: pypi.org, files.pythonhosted.org, registry.npmjs.org); the proxy reads the same
  file and reloads it on SIGHUP, which the plugin sends after `egress_allow` and when the file is edited by hand. The agent can *request* a domain with the
  `egress_allow` tool, which is `APPROVE` tier: a human must click Approve each time.
- Host notes: with pasta (podman ≥ 5.3) `host.containers.internal` maps to the host's loopback, so the proxy can bind `127.0.0.1`. With older podman or
  slirp4netns it is the host's LAN address: set `SANDBOX_EGRESS_LISTEN` to an address the container can reach (and firewall that port from the LAN).
  No bind mounts or unix sockets are involved, so there are no SELinux labelling issues.
- Residual risks: the allowlist is global (approving a domain opens it for every session) and decisions are no longer attributed to a session. Any local
  user on the host can also use the proxy port. Any allowlisted site that accepts uploads can be used to exfiltrate the workspace; keep the list short and
  secrets out of `/work`.
- Verified with the podman stub, an nsenter stub and the real proxy process; the real-container path is covered by `REAL_PODMAN=1` tests only.

## Example
```js
const sandbox = k.services.get('sandbox')
const r = await sandbox.exec({ session: 's1', argv: ['python3', '-c', 'print(6*7)'], timeoutMs: 10_000 })
// r.stdout === '42\n', r.exitCode === 0, r.files === []
await sandbox.writeFiles('s1', { 'data.txt': 'hello' })       // lands in /work/data.txt
await sandbox.reset('s1')                                      // kill the container, keep the files
```
