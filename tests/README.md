# Tests
Unzip over the project root (so `tests/` sits next to `kernel/` and `plugins/`), then:

    npm install
    npm test                  # 51 tests, ~40 s: log, dispatcher, loader, agent loop (+render property), sandbox via stub podman,
                              #   egress proxy (real process) + plugin, process plugin (needs python3), HTTP/SSE/guard, docs-vs-runtime
    pip install playwright && playwright install chromium
    bash tests/e2e/run-ui.sh  # browser end-to-end with mock LLM

`tests/bin/podman` is a stub that runs commands on the host WITHOUT isolation; it exercises the plumbing, not the container boundary.
`tests/fixtures/plugins/*` are test-only plugins (scripted llm, deliberately broken plugins, env dump).
Not covered anywhere: real Podman (internal-network DNS, `--network a,b`, userns), the real image build, real Azure/Claude calls.
