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
- One rootless container per session, `podman run -d --rm … tini -- sleep infinity`, commands via `podman exec`. Workspace `harness-data/workspaces/<session>` is mounted at `/work`; `HOME=/work/.home`
  so `pip install` (PIP_USER) and `npm install -g` persist. Idle containers are stopped after `SANDBOX_IDLE_MIN` (30); leftovers from a previous run are removed at start.
- Flags: `--network=none|<internal net> --read-only --tmpfs=/tmp --cap-drop=ALL --security-opt=no-new-privileges --pids-limit --memory --memory-swap --cpus --ulimit=fsize,nofile --userns=keep-id --volume=<ws>:/work:rw,Z`.
- **Timeout or Stop kills the whole container** (individual exec'd processes cannot be targeted reliably); it restarts on the next call. Background processes die with it.
- One image: `npm run sandbox:build` → `localhost/chat-sandbox:latest` (Debian, Python 3, Node 22, git, curl, jq, numpy/pandas/matplotlib/scipy/sympy, tsx/esbuild/react).

## Network egress (`egress` service, plugin `sandbox-egress`)
```
sandbox container ──(internal network, no gateway, no DNS)──► chatsbx-egress proxy ──(normal network)──► allowlisted hosts
```
- The sandbox is attached **only** to a `podman network create --internal` network: it has no route out. Its `HTTP(S)_PROXY` points at the proxy by name.
- The proxy (`plugins/sandbox-egress/proxy/egress-proxy.mjs`, runs in the sandbox image) requires `Proxy-Authorization` (`<session>:<hmac(secret, session)>`),
  allows only allowlisted hosts on ports 80/443, **resolves DNS itself and connects to the resolved IP**, refuses IP literals and any host that resolves to a private,
  loopback, link-local (cloud metadata), CGNAT or ULA address, and logs one JSON line per decision. The kernel turns those into `x.egress` events on the right session.
- The allowlist is `harness-data/plugins/sandbox-egress/allow.txt` (default: pypi.org, files.pythonhosted.org, registry.npmjs.org). The agent can *request* a domain with the
  `egress_allow` tool, which is `APPROVE` tier: a human must click Approve each time.
- Residual risk (be honest with yourself): any allowlisted site that accepts uploads can be used to exfiltrate what is in the sandbox workspace. Keep the list short, keep secrets out of
  `/work`, and read the `x.egress` events.
- Not verified against a real Podman here; internal-network name resolution (`chatsbx-egress` via aardvark-dns) and `--network a,b` behaviour vary by Podman/netavark version.
