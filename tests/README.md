# Tests
Unzip over the project root (so `tests/` sits next to `kernel/` and `plugins/`), then:

    npm install
    npm test                  # 56 tests (4 skipped without REAL_PODMAN), ~40 s: log, dispatcher, loader, agent loop (+render property), sandbox via stub podman,
                              #   egress proxy (real process) + plugin, process plugin (needs python3), HTTP/SSE/guard, docs-vs-runtime
    pip install playwright && playwright install chromium
    bash tests/e2e/run-ui.sh  # browser end-to-end with mock LLM

The multi-user gateway (docs/MULTIUSER.md): `gateway.test.mjs` (users, sessions, profiles, generated configs, slots, end to end with real kernels), `gateway-lockout.test.mjs` (sign-in lockouts kept across restarts, unlocks from the command line, no hint of which names exist), `gateway-backup.test.mjs` (backup, check and restore: what is in the archive and what is left out, 0600, no secret in any output, hostile / damaged / cut-off archives refused with nothing left behind, restore and sign-in with the old key, `age`, the per-user hold with a real gateway, the lock, the CLI), `gateway-placement.test.mjs` (prod and debug mode: a folder in a home, the checkout, behind a symlink or a bind mount, a podman store in a home, permissions, the banner at start, kernel launch and stop), `gateway-sweep.test.mjs` (a kernel's leftover sandbox containers are removed by label before its slots are freed, the next start waits, a hold sweeps whether or not the kernel ran), `gateway-compaction-meter.test.mjs` (a real llm plugin and agent-loop against the endpoint share: compaction calls are metered like chat and stop at the daily limit), `gateway-tls.test.mjs` (the client address behind a trusted proxy, the listen check, the security headers), `meters.test.mjs`, `shares.test.mjs` (the llama.cpp and s2cache shares against fake upstreams) `gateway-shares.test.mjs` (settings, generated config, `gateway profiles`, a real kernel reaching the share), `outbound`, `own`, `endpoints`, `gateway-own` (users' own keys, endpoints and s2cache) and `gateway-me` (the user's pages: cards, editors, Fetch models, drafts, the restart banner; every page checked for no form in a form, no script, no secret). A real-browser check of those pages, with light and dark screenshots: `npm i --no-save playwright-core && CHROME=/usr/bin/google-chrome node scripts/me-browser-check.mjs`. Run them one file at a time, with a timeout: `REPO=$PWD timeout 120 node --test tests/shares.test.mjs`.

`tests/bin/podman` is a stub that runs commands on the host WITHOUT isolation; it exercises the plumbing, not the container boundary.
`tests/fixtures/plugins/*` are test-only plugins (scripted llm, deliberately broken plugins, env dump).
`tests/options-coverage.test.mjs` checks that every option (kernel and plugins) is in `harness.config.example.yaml`, shown exactly once by `GET /config` with its shell variable, that no shell variable is declared twice and that the docs name no undeclared variable; `tests/env-declared.test.mjs` that the code reads no undeclared one (internal names: `tests/env-internal.mjs`).
`tests/confine.test.mjs` checks bwrap confinement of process plugins (what a sandbox sees, the ban on nested user namespaces, the probe and strict mode); `tests/netproxy-socket.test.mjs` the egress proxy over a Unix socket (bwrap command line, `netMode`, the forwarder, a process plugin and a host in their own network namespace reaching only the proxy, `"network": "host"`; fixtures `host-net`, `net-py`); `tests/hosts-bwrap.test.mjs` the same for plugin hosts (fixtures `host-probe`, `host-probe-exec`). Both skip where bwrap does not work; `tests/fs-attach.test.mjs` needs the external fs-attach plugin: set `EXTERNAL_PLUGINS` to the plugins repo (colon-separated folders), otherwise it skips.
`tests/agent-summaries.test.mjs` tests range summaries in `render.ts` without a kernel (which summaries are in force, the notes message, the block of the user's own words, the pinned request, fenced tool output, old summaries unchanged); `tests/agent-context.test.mjs` compaction end to end with the fake model (summaries cover only new events, pin, chunks, merge, old logs, the usage trigger, text from a tool result copied into the notes never reaching the user block).
`tests/security.test.mjs` covers the security review fixes (docs/SECURITY.md): sign-in link and cookie, token file, env allowlist and hand-edit
settings, kernel-only approvals, actor claims (fixture `forger`, in-process and as a plugin host), `assets()` containment. The egress-proxy
port rules are in `capabilities.test.mjs`.
Not covered anywhere: real Podman (unix-socket bind mounts, userns), the real image build, real Azure/Claude calls.

## Real Podman
`REAL_PODMAN=1 npm run test:podman` (needs the image: `npm run sandbox:build` or `SANDBOX_IMAGE=localhost/...`). Checks hardening flags took effect (read-only root, CapEff 0, NoNewPrivs, no direct network/DNS),
timeout/Stop, and the egress path (pasta + the nftables lockdown: no direct connections, only the host proxy `egress_proxy.py`, 403 for non-allowlisted hosts). Add `REAL_PODMAN_NET=1` for one real HTTPS HEAD to pypi.org via CONNECT.
It creates only the per-session `chatsbx-<session>` container.

## Example
```bash
npm test                                   # everything except real Podman and the browser test
node --test tests/egress.test.mjs          # one file
npm run lint:style                         # (same as node --test tests/style.test.mjs)
REAL_PODMAN=1 npm run test:podman          # real containers
bash tests/e2e/run-ui.sh                   # browser test (Playwright)
```
