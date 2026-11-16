# Tests
Unzip over the project root (so `tests/` sits next to `kernel/` and `plugins/`), then:

    npm install
    npm test                  # 56 tests (4 skipped without REAL_PODMAN), ~40 s: log, dispatcher, loader, agent loop (+render property), sandbox via stub podman,
                              #   egress proxy (real process) + plugin, process plugin (needs python3), HTTP/SSE/guard, docs-vs-runtime
    pip install playwright && playwright install chromium
    bash tests/e2e/run-ui.sh  # browser end-to-end with mock LLM

`tests/bin/podman` is a stub that runs commands on the host WITHOUT isolation; it exercises the plumbing, not the container boundary.
`tests/fixtures/plugins/*` are test-only plugins (scripted llm, deliberately broken plugins, env dump).
Not covered anywhere: real Podman (internal-network DNS, `--network a,b`, userns), the real image build, real Azure/Claude calls.

## Real Podman
`REAL_PODMAN=1 npm run test:podman` (needs the image: `npm run sandbox:build` or `SANDBOX_IMAGE=localhost/...`). Checks hardening flags took effect (read-only root, CapEff 0, NoNewPrivs, no direct network/DNS),
timeout/Stop, and the egress path (sandbox only on the internal network, proxy resolves by name, 403 for non-allowlisted hosts, 407 for bad credentials, `x.egress` events). Add `REAL_PODMAN_NET=1` for one real HTTPS HEAD to pypi.org via CONNECT.
It creates `chatsbx-egress` and the network `chatsbx-test-internal` and removes them afterwards.
