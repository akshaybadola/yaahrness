# sandbox-egress

Outbound-network allowlist for the sandbox. One proxy, `egress_proxy.py` (stdlib asyncio), runs on the
host as a child of the kernel. Sandbox containers start on podman's rootless network (pasta), and
before any command runs in them the engine calls this plugin's `attach()`, which writes nftables
rules into the container's network namespace with `nsenter` (`firewall.js`): everything is dropped
except loopback and the proxy's address:port. If that fails, the container is killed. Details and
residual risks: `docs/SANDBOX_CONTRACT.md`.

```
 sandbox (--network=pasta, nft: drop all but proxy:3128)               host
 pip/curl -> HTTP(S)_PROXY=http://host.containers.internal:3128  ==>  egress_proxy.py (allowlist) -> internet
```

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `egress` | `list()`, `add(domain)` (also SIGHUPs the proxy), `isAllowed(host)`, `health()` (python3, nsenter, nft runnable), `network(session)` → `{network:'pasta', args:[], env, start:[], ready:null, attach}` (starts the proxy on first use); `attach({pid, exec})` applies the firewall and throws on failure |
| tools | `egress_allow` | tier **APPROVE** (always asks a human). `{domain, reason}`; adds to the allowlist; rejects IPs, `localhost`, bare-TLD wildcards |
| | `egress_list` | tier READ |
| contributes | `ui.renderer` | `{kind:'x.egress', module:'egress-event.js'}` (renders `x.egress` events in older sessions; no longer emitted) |
| | `assets:ui` | serves `ui/*` at `/api/assets/sandbox-egress/` |
| onStop | | stops the proxy, stops watching the allowlist |
| routes / policies / context / events / lifecycle | – | |
| env / config | `SANDBOX_EGRESS_PORT` (3128), `SANDBOX_EGRESS_LISTEN` (`127.0.0.1`, host bind address), `SANDBOX_EGRESS_NETWORK` (`pasta`), `SANDBOX_EGRESS_PROXY_HOST` (`host.containers.internal`, used in `HTTP_PROXY`), `SANDBOX_EGRESS_PROXY_ADDR` (IP for the nft rule; default: read from the container's `/etc/hosts`), `SANDBOX_EGRESS_PYTHON` / `_NSENTER` / `_NFT` (binaries); config `allow: [...]` = initial allowlist | |
| files | `<home>/plugins/sandbox-egress/allow.txt` | one host per line, `*.x.com` = subdomains only; read by the plugin and the proxy, reloaded when it changes |
| processes | `python3 egress_proxy.py` | one per kernel, on the host |

Proxy behaviour: ports 80/443 only; host must be allowlisted; IP literals refused; DNS resolved in
the proxy and non-global addresses (loopback, private, link-local/metadata, CGNAT, ULA) refused; one
request per plain-HTTP connection; ALLOW/DENY lines go to the kernel log.

## Files
| file | purpose |
|---|---|
| `index.js` | plugin entry: service, tools, proxy process, `attach()` |
| `egress_proxy.py` | the host proxy (HTTP + CONNECT, whitelist file, SIGHUP reload) |
| `firewall.js` | `buildRules`, `applyFirewall` (nsenter + nft, verified), `proxyAddrFromHosts` |
| `filter.js` | `matches`, `parseAllow` |
| `allowlist.js` | `normalizeDomain`, `createAllowlist` (file-backed list) |

## Example
```js
const egress = k.services.get('egress')
egress.isAllowed('pypi.org')            // true
egress.add('https://huggingface.co/x')  // stores "huggingface.co", proxy reloads
const net = await egress.network('s1')  // { network: 'pasta', env: {HTTPS_PROXY: …}, attach, … }
await net.attach({ pid, exec })         // nft lockdown of that container (throws on failure)
```
