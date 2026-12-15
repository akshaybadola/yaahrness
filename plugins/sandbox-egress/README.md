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
| tools | `egress_allow` | tier **APPROVE** (always asks a human). `{domain, reason}`; adds to the allowlist (in a chat that uses a workspace: to that workspace's domains, see plugins/workspace/README.md); rejects IPs, `localhost`, bare-TLD wildcards |
| | `egress_list` | tier READ |
| contributes | `ui.renderer` | `{kind:'x.egress', module:'egress-event.js'}` (renders `x.egress` events in older sessions; no longer emitted) |
| | `assets:ui` | serves `ui/*` at `/api/assets/sandbox-egress/` |
| onStop | | stops the proxy, stops watching the allowlist |
| routes / policies / context / events / lifecycle | – | |
| config (shell variable) | keys of `plugins.config["sandbox-egress"]`, shown with sandbox-podman's under Settings → Config → Sandbox, group Network (`settings.section`, `sectionOrder` 20); each overridden from the shell by the variable in front: `SANDBOX_EGRESS_PORT` (3128, `port`), `SANDBOX_EGRESS_LISTEN` (`listen`, `127.0.0.1`, host bind address), `SANDBOX_EGRESS_PROXY_HOST` (`proxyHost`, `host.containers.internal`, used in `HTTP_PROXY`), `SANDBOX_EGRESS_PROXY_ADDR` (`proxyAddr`, proxy IP as seen from the sandbox; default: the backend resolves the host name), `SANDBOX_EGRESS_PYTHON` (`python`, hand-edit only); no shell variable: `allow: [...]` (initial allowlist), `allowPrivate` (tests only) | |
| workspaces | optional service `workspace`; subscribes `workspace.select`; lifecycle `session.deleted` | registers section `sandbox-egress` (`{allow: [domain]}`); `egress_allow` saves into the chat's workspace through `workspace.amend` (needs service `workspace` ^1.1.0). With it on, `proxy(session)` adds a per-chat credential to the proxy URLs (service `egress` 1.1.0); the proxy (`--overlay`) adds that chat's domains, answers `407` + `Proxy-Authenticate: Basic` to a credential-less request for a host outside the base list while an overlay is in use, and `403` otherwise. See plugins/workspace/README.md |
| files | `<home>/plugins/sandbox-egress/overlay.json` | `{sha256(token): [domains]}`, mode 0600, rewritten when a workspace or pick changes; the proxy re-reads it when its mtime changes |
| files | `<home>/plugins/sandbox-egress/allow.txt` | one host per line, `*.x.com` = subdomains only; read by the plugin and the proxy, reloaded when it changes |
| processes | `python3 egress_proxy.py` | one per kernel, on the host |

Proxy behaviour: ports 80/443 only; host must be allowlisted; IP literals refused; DNS resolved in
the proxy and non-global addresses (loopback, private, link-local/metadata, CGNAT, ULA) refused; one
request per plain-HTTP connection; ALLOW/DENY lines go to the kernel log.

## Files
| file | purpose |
|---|---|
| `index.ts` | plugin entry: service, tools, proxy process |
| `egress_proxy.py` | the host proxy (HTTP + CONNECT, whitelist file, SIGHUP reload) |
| `filter.ts` | `matches`, `parseAllow` |
| `allowlist.ts` | `normalizeDomain`, `createAllowlist` (file-backed list) |

## Example
```js
const egress = k.services.get('egress')
egress.isAllowed('pypi.org')            // true
egress.add('https://huggingface.co/x')  // stores "huggingface.co", proxy reloads
await egress.proxy()                    // { host: 'host.containers.internal', addr: null, port: 3128, env: {HTTPS_PROXY: …} }
```
