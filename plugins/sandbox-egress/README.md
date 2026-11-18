# sandbox-egress

The network policy for sandboxes: the allowlist, the approval flow and one allowlist proxy,
`egress_proxy.py` (stdlib asyncio), on the host as a child of the kernel. It does not touch
containers. Each sandbox backend asks for `proxy()` and confines its sandbox to it; sandbox-podman
does it with pasta + nftables in the container's network namespace and kills the container if that
fails. Details and residual risks: `docs/SANDBOX_CONTRACT.md`.

```
 sandbox (podman backend: pasta, nft drop all but proxy:3128)          host
 pip/curl -> HTTP(S)_PROXY=http://host.containers.internal:3128  ==>  egress_proxy.py (allowlist) -> internet
```

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `egress` | `list()`, `add(domain)` (also SIGHUPs the proxy), `isAllowed(host)`, `health()` (python3 runnable), `proxy()` → `{host, addr, port, env}` (starts the proxy on first use) |
| tools | `egress_allow` | tier **APPROVE** (always asks a human). `{domain, reason}`; adds to the allowlist; rejects IPs, `localhost`, bare-TLD wildcards |
| | `egress_list` | tier READ |
| contributes | `ui.renderer` | `{kind:'x.egress', module:'egress-event.js'}` (renders `x.egress` events in older sessions; no longer emitted) |
| | `assets:ui` | serves `ui/*` at `/api/assets/sandbox-egress/` |
| onStop | | stops the proxy, stops watching the allowlist |
| routes / policies / context / events / lifecycle | – | |
| env / config | `SANDBOX_EGRESS_PORT` (3128), `SANDBOX_EGRESS_LISTEN` (`127.0.0.1`, host bind address), `SANDBOX_EGRESS_PROXY_HOST` (`host.containers.internal`, used in `HTTP_PROXY`), `SANDBOX_EGRESS_PROXY_ADDR` (proxy IP as seen from the sandbox; default: the backend resolves the host name), `SANDBOX_EGRESS_PYTHON`; config `allow: [...]` = initial allowlist | |
| files | `<home>/plugins/sandbox-egress/allow.txt` | one host per line, `*.x.com` = subdomains only; read by the plugin and the proxy, reloaded when it changes |
| processes | `python3 egress_proxy.py` | one per kernel, on the host |

Proxy behaviour: ports 80/443 only; host must be allowlisted; IP literals refused; DNS resolved in
the proxy and non-global addresses (loopback, private, link-local/metadata, CGNAT, ULA) refused; one
request per plain-HTTP connection; ALLOW/DENY lines go to the kernel log.

## Files
| file | purpose |
|---|---|
| `index.js` | plugin entry: service, tools, proxy process |
| `egress_proxy.py` | the host proxy (HTTP + CONNECT, whitelist file, SIGHUP reload) |
| `filter.js` | `matches`, `parseAllow` |
| `allowlist.js` | `normalizeDomain`, `createAllowlist` (file-backed list) |

## Example
```js
const egress = k.services.get('egress')
egress.isAllowed('pypi.org')            // true
egress.add('https://huggingface.co/x')  // stores "huggingface.co", proxy reloads
await egress.proxy()                    // { host: 'host.containers.internal', addr: null, port: 3128, env: {HTTPS_PROXY: …} }
```
