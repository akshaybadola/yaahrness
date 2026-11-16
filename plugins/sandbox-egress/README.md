# sandbox-egress
Outbound-network allowlist for the sandbox. The sandbox container sits on a Podman `--internal` network (no route out); the only thing it can reach is an authenticating proxy container that enforces the allowlist. Details and residual risks: `docs/SANDBOX_CONTRACT.md`.

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `egress` | `list()`, `add(domain)`, `isAllowed(host)`, `health()`, `network(session)` → `{network, env:{HTTP(S)_PROXY…}}` (starts the proxy on first use), `tokenFor(session)` |
| tools | `egress_allow` | tier **APPROVE** (always asks a human). `{domain, reason}`; adds to the allowlist; rejects IPs, `localhost`, bare-TLD wildcards |
| | `egress_list` | tier READ |
| events logged | `x.egress` | `{host, port, verdict: allow\|deny, reason, method}` on the session that made the request (actor `system`), de-duplicated per host |
| contributes | `ui.renderer` | `{kind:'x.egress', module:'egress-event.js'}` |
| | `assets:ui` | serves `ui/*` at `/api/assets/sandbox-egress/` |
| onStop | | stops the log tail (the proxy container keeps running; it is `--rm` and reused) |
| routes / policies / context / lifecycle | – | |
| env / config | `SANDBOX_PODMAN`, `SANDBOX_IMAGE`, `SANDBOX_EGRESS_NETWORK` (chatsbx-internal), `SANDBOX_EGRESS_EXTERNAL_NETWORK` (podman — a network with outbound access), `SANDBOX_EGRESS_PORT` (3128); config `allow: [...]` = initial allowlist | |
| files | `<home>/plugins/sandbox-egress/allow.txt` | one host per line, `*.x.com` = subdomains only; reloaded by the proxy on change |
| | `<home>/plugins/sandbox-egress/secret` | HMAC key for per-session proxy credentials (0600) |
| processes | `podman run chatsbx-egress` (image: the sandbox image, runs `proxy/egress-proxy.mjs`), `podman logs -f` | |

Proxy behaviour: `Proxy-Authorization` required; ports 80/443; DNS resolved in the proxy and the connection goes to that IP; IP literals and private/loopback/link-local/CGNAT/ULA targets refused; one JSON log line per decision.
