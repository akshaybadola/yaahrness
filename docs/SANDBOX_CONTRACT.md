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
- Flags: `--network=none --read-only --tmpfs=/tmp --cap-drop=ALL --security-opt=no-new-privileges --pids-limit --memory --memory-swap --cpus --ulimit=fsize,nofile --userns=keep-id --user=<your uid>:<gid> --volume=<ws>:/work:rw,Z`.
- **Timeout or Stop kills the whole container** (individual exec'd processes cannot be targeted reliably); it restarts on the next call. Background processes die with it.
- One image: `npm run sandbox:build` → `localhost/chat-sandbox:latest` (Debian, Python 3, Node 22, git, curl, jq, numpy/pandas/matplotlib/scipy/sympy, tsx/esbuild/react).

## Network egress (`egress` service, plugin `sandbox-egress`)
```
sandbox (--network=none)
  pip/curl -> 127.0.0.1:3128 -> forward.py -> /run/egress/egress.sock ==> kernel process: proxy.js -> allowlisted hosts
```
- The sandbox has **no network at all** (`--network=none`). The per-session socket directory is bind-mounted read-only at `/run/egress`; a python forwarder
  (`plugins/sandbox-egress/forwarder/forward.py`, needs `python3` in the image) started with `podman exec -d` bridges `127.0.0.1:3128` to the socket.
  `HTTP(S)_PROXY` points at the forwarder.
- The socket identifies the session, so there are no credentials, no second container and no Podman network or DNS.
- The proxy (`plugins/sandbox-egress/proxy.js`, in the kernel process) allows only allowlisted hosts on ports 80/443, **resolves DNS itself and connects to the validated address**,
  refuses IP literals and any host that resolves to a private, loopback, link-local (cloud metadata), CGNAT or ULA address, and reports each decision as an `x.egress` event on the session.
- Container contract: `egress.network(session)` returns `{ network: 'none', args: [extra podman run args], env: {HTTP(S)_PROXY…}, start: [argv…] (run with podman exec -d), ready: argv (polled until exit 0) }`.
  The engine consumes it generically, so another egress implementation can replace this plugin.
- The allowlist is `harness-data/plugins/sandbox-egress/allow.txt` (default: pypi.org, files.pythonhosted.org, registry.npmjs.org). The agent can *request* a domain with the
  `egress_allow` tool, which is `APPROVE` tier: a human must click Approve each time.
- Host notes: the socket path must be under 108 bytes (`SANDBOX_EGRESS_RUN_DIR`); SELinux hosts need `SANDBOX_EGRESS_MOUNT_OPTS=ro,z`; the socket is owned by the kernel user, which must match the container `--user` (keep-id).
- Residual risk (be honest with yourself): any allowlisted site that accepts uploads can be used to exfiltrate what is in the sandbox workspace. Keep the list short, keep secrets out of
  `/work`, and read the `x.egress` events.
- Verified with the podman stub and the forwarder on the host; the real-container path is covered by `REAL_PODMAN=1` tests only.

## Example
```js
const sandbox = k.services.get('sandbox')
const r = await sandbox.exec({ session: 's1', argv: ['python3', '-c', 'print(6*7)'], timeoutMs: 10_000 })
// r.stdout === '42\n', r.exitCode === 0, r.files === []
await sandbox.writeFiles('s1', { 'data.txt': 'hello' })       // lands in /work/data.txt
await sandbox.reset('s1')                                      // kill the container, keep the files
```
