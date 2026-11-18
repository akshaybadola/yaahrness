# sandbox-egress

Outbound-network allowlist for the sandbox. The sandbox container runs with `--network=none`. For each
session this plugin runs an allowlist proxy **inside the kernel process**, listening on a unix socket
that is bind-mounted into the container. A tiny python forwarder in the container bridges
`127.0.0.1:3128` to that socket, so `HTTP_PROXY` just works. The socket identifies the session: no
credentials, no second container, no Podman network. Details and residual risks:
`docs/SANDBOX_CONTRACT.md`.

```
 sandbox (--network=none)                          kernel process
 pip/curl -> 127.0.0.1:3128 -> forward.py -> /run/egress/egress.sock ==> proxy.js (allowlist) -> internet
```

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `egress` | `list()`, `add(domain)`, `isAllowed(host)`, `health()`, `network(session)` → `{network:'none', args, env, start, ready}` (creates the session's proxy socket on first use) |
| tools | `egress_allow` | tier **APPROVE** (always asks a human). `{domain, reason}`; adds to the allowlist; rejects IPs, `localhost`, bare-TLD wildcards |
| | `egress_list` | tier READ |
| events logged | `x.egress` | `{host, port, verdict: allow\|deny, reason, method}` on the session that made the request (actor `system`), de-duplicated per host |
| lifecycle | `session.deleted` | closes that session's proxy and removes its socket directory |
| contributes | `ui.renderer` | `{kind:'x.egress', module:'egress-event.js'}` |
| | `assets:ui` | serves `ui/*` at `/api/assets/sandbox-egress/` |
| onStop | | closes every proxy |
| routes / policies / context | – | |
| env / config | `SANDBOX_EGRESS_PORT` (3128, port inside the container), `SANDBOX_EGRESS_RUN_DIR` (socket directory, default `$TMPDIR/chatsbx-<uid>`; path must stay under 100 chars), `SANDBOX_EGRESS_MOUNT_OPTS` (`ro`; use `ro,z` on SELinux hosts); config `allow: [...]` = initial allowlist | |
| files | `<home>/plugins/sandbox-egress/allow.txt` | one host per line, `*.x.com` = subdomains only; re-read when it changes |
| | `<runDir>/<session>/egress.sock` | per-session proxy socket (dir 0700, socket 0600) |
| processes | none | the forwarder runs in the sandbox container via `podman exec -d` |

Proxy behaviour: ports 80/443 only; host must be allowlisted; DNS resolved in the proxy and the
connection goes to the validated address (every address is tried in order); IP literals and
private/loopback/link-local/CGNAT/ULA/metadata targets refused; max 64 tunnels per session; one
`x.egress` event per decision.

## Files
| file | purpose |
|---|---|
| `index.js` | plugin entry: service, tools, per-session proxy lifecycle, container setup contract |
| `proxy.js` | `createEgressProxy()` — the HTTP/CONNECT proxy server |
| `filter.js` | `matches`, `parseAllow`, `isPrivateIp`, `connectAny` |
| `allowlist.js` | `normalizeDomain`, `createAllowlist` (file-backed list) |
| `forwarder/forward.py` | in-container TCP → unix-socket bridge (needs `python3` in the image) |

## Example
```js
const egress = k.services.get('egress')
egress.isAllowed('pypi.org')            // true
egress.add('https://huggingface.co/x')  // stores "huggingface.co"
await egress.network('s1')              // { network: 'none', args: ['--volume=…'], env: {HTTPS_PROXY: …}, … }
```
