# yaahrness: yet another agent harness

A small, security-first platform for running LLM agents on your own machine. A plugin kernel
with an agent loop, a rootless Podman sandbox per chat, and a web UI. **Everything except the
kernel is a plugin**, including the agent, the model access, the sandbox and the UI.

I built it to let agents do real work, such as running and rerunning ML training jobs on GPU VMs
or triaging research papers, without giving them my machine.

> **Status:** alpha (v0.9). Linux only. Used daily by its author; APIs and config may still change.

## Why another harness

Most agent harnesses trust the model and hope the system prompt holds. yaahrness starts from the
other side:

- **Safety lives in code, not prompts.** Tools have permission tiers (`READ` / `ACT` / `APPROVE`),
  and approvals and policies are enforced in the kernel's dispatcher. A plugin cannot lower a
  tool's tier or skip the dispatcher.
- **No host shell, ever.** The agent runs code only inside a per-chat container with no network.
  There is no "full access" mode.
- **The log is the only durable state.** One append-only JSONL file per chat. The model's context
  is rebuilt from the log alone, so every request can be replayed, diffed and audited.
- **Plugins declare what they touch.** Events, sessions, tools, secrets and hosts are checked on
  every kernel call. Untrusted plugins run out of process under bubblewrap.
- **Autonomy is bounded and explicit.** *Mandates* let you pre-approve, at the start of a chat, an
  envelope of tool calls the agent may run without asking. Task plans have success conditions
  checked in code, not judged by the model.

## Architecture

```
          web UI · Emacs · any client
                     │  HTTP + SSE (localhost, token, one-time login link)
┌────────────────────▼────────────────────────────────────────────┐
│ kernel  session log · event bus · tool dispatcher (tiers,       │
│         policies, approvals, mandates) · plugin loader ·        │
│         capability checks · settings                            │
└────┬─────────────────────┬─────────────────────────┬────────────┘
     │ k API               │ k API over RPC          │ JSON-lines
 core plugins          plugin hosts              process plugins
 (in-process,          (Node, bwrap +            (any language,
  trusted folder)       Node permissions)         bwrap, declared secrets)
                                │
              sandbox service ──┴── rootless Podman, one container per chat,
                                    --network=none, egress only via allowlist proxy
```

The kernel (`kernel/`, TypeScript on Node 22) is the session log, the event bus, the tool
dispatcher, the plugin loader and the HTTP/SSE API. Everything else is in `plugins/`.

## Plugins

| Area | Plugin | What it does |
|---|---|---|
| Agent | `agent-loop` | Tool-calling loop: builds context from the log, streams replies, queued and steering messages, modes, per-chat plugin and toolset switches, context compaction |
| | `coding` | Working rules and modes (orient, plan, work, verify) for a coding agent in the sandbox |
| | `tasks` | Task plans with success conditions checked in code; autopilot inside a mandate, one clean-context retry on failure |
| Models | `llm` | Azure OpenAI, OpenAI and any OpenAI-compatible endpoint (llama.cpp, vLLM, …), Anthropic, Gemini; every call logged |
| Sandbox | `sandbox-podman` | One rootless container per chat, read-only root, no capabilities, resource limits, workspace at `/work`, read-only data folders |
| | `sandbox-egress` | Per-chat domain allowlist proxy; the agent can only *ask* for a domain |
| | `code-exec` | `bash` and `run_code` (Python, JS/TS, React preview) in the sandbox |
| | `sandbox-files` | File tools with access rules (none / read-only / read-write / approve) and undo |
| | `sandbox-git` | Import a branch into the sandbox; export the agent's work as a reviewed patch you apply as a new branch |
| | `sandbox-console` | Interactive terminal in a chat's sandbox, for you only, never the agent |
| Control | `approvals` | Ask / Auto / Always-allow for `ACT` tools; `APPROVE` tools always ask |
| | `mandates` | Pre-approved envelopes of tool calls, approved before the agent acts, enforced by the kernel |
| | `guard` | Daily budgets (tokens, VM hours, …) and per-plugin approval modes |
| | `slots` | Limits on concurrent sandboxes (or kept by a supervisor: `docs/MANAGED_MODE.md`) |
| Automation | `scheduler` | Prompts, wakes or tool calls at a time, after a delay, or on a schedule (cron); jobs carry no permissions of their own |
| | `workspace` | Named per-project setups: folders, repos, sandbox limits, egress domains, plugin switches |
| | `notify` | Notifications and questions to the user, with pluggable senders |
| UI | `ui-web` | React chat UI with side panels, settings editor and archive |
| | `trajectory` | Any chat as a timeline: model and tool calls, tokens, timings, dry replay, diff of two chats |

Application plugins live in their own repos and load through `pluginDirs`. Examples include a
remote-training plugin (launch, monitor and analyse GPU runs) and a paper-discovery plugin. A
minimal process plugin in Python is in `examples/plugins/echo-py`.

## Quick start

You need Linux, Node 22.18 or newer, and rootless Podman for the sandbox. Optional: `bubblewrap`, which
confines out-of-process plugins (see [Make plugin confinement mandatory](docs/CONFIG_GUIDE.md#make-plugin-confinement-mandatory)).

```bash
git clone https://github.com/akshaybadola/yaahrness && cd yaahrness
npm run setup                                  # dependencies + the web UI
cp harness.config.minimal.yaml harness.config.yaml
$EDITOR harness.config.yaml                    # a model provider and its key
npm run sandbox:build                          # once: the sandbox image (Python 3, Node 22, git, …)
npm start                                      # prints a one-time login link: open it
```

Then ask for something that needs code, such as *"plot sin(x) for x in 0..10 and show me the image"*. The tool
card asks before running; the chat's tools mode decides what runs without asking.

Next: [the configuration guide](docs/CONFIG_GUIDE.md) by task (local models, your data, your repositories,
autonomy, scheduling, plugins), and ready-made configs in [`examples/configs/`](examples/configs/).

| Problem | Fix |
|---|---|
| The login link expired or you lost it | `npm run login` |
| Tool calls fail with `'podman' was not found on PATH` | install Podman (rootless), then `npm run sandbox:build`. Chat without tools works meanwhile |
| A log warning that plugins run unconfined | install `bubblewrap`; on Ubuntu 24.04 also allow unprivileged user namespaces for it |
| `pip install` fails inside the sandbox | allow the domain: see [Let the sandbox reach the network](docs/CONFIG_GUIDE.md#let-the-sandbox-reach-the-network) |
| A setting in the YAML has no effect | `npm run config:check` finds unknown keys |
| No local images to build from, or slow downloads | `SANDBOX_BASE_IMAGE=localhost/<image> SANDBOX_INSTALL=none npm run sandbox:build`, then `npm run sandbox:check` |

`npm run dev` runs Vite and the kernel together for working on the UI. `npm run pty:install` adds real
terminals to the sandbox console (needs a C++ toolchain).

### Running under a supervisor

A kernel can run for one user under a supervisor (such as a login gateway) in **managed mode**: the user keeps
their chats, tools and approvals, and the operator owns the configuration. The harness ships the kernel side;
the contract is in [`docs/MANAGED_MODE.md`](docs/MANAGED_MODE.md).

## Security, in short

| Boundary | What holds it |
|---|---|
| Code execution | Rootless Podman, read-only root, no capabilities, resource limits; the agent runs anything, but only in its container |
| Host files | Nothing visible unless allowed: read-only data folders under configured roots; git repos imported as fresh clones without hooks; agent work returns only as a patch you apply |
| Network | Container has `--network=none`; egress only through a per-chat allowlist proxy over a unix socket. Allowlisted upload sites can still exfiltrate data: keep the list short |
| API | Localhost only (Host/Origin checks) + a token on every route; browser signs in via a one-time link and an HttpOnly cookie |
| Plugins | Trusted folder in-process; others in a bwrap-confined plugin host or process, with declared capabilities and only granted secrets |

**Known gaps** (tracked in `docs/SECURITY.md`): no seccomp or cgroup limits yet for confined
plugins; no confinement on macOS or Windows; a malicious UI module shares the page's sign-in.
Read `docs/SECURITY.md` before running third-party plugins.

## Documentation

| Doc | Contents |
|---|---|
| `docs/CONFIG_GUIDE.md` | **Start here:** setup by task |
| `docs/DESIGN.md` | Goals, principles, current status, changelog |
| `docs/SECURITY.md` | Every boundary, what it protects, open gaps |
| `docs/CONFIGURATION.md` | Reference: config file, shell overrides, logging, state on disk |
| `docs/WEB_UI.md` | Using the web UI and the Settings editor |
| `docs/PLUGIN_CONTRACT.md` | The `k` API for Node plugins |
| `docs/PLUGIN_PROTOCOL.md` | JSON-lines protocol for plugins in any language |
| `docs/SANDBOX_CONTRACT.md` | The sandbox service, Podman and egress design and limits |
| `docs/EVENTS.md` | The session log: event kinds, forks, ephemeral events |
| `docs/KERNEL_HTTP_API.md` | Every HTTP/SSE route |
| `docs/UI_CONTRACT.md` | What a UI must do; the `ui.renderer` extension point |
| `docs/MANAGED_MODE.md` | Running a kernel under a supervisor |

Each plugin also has its own README with an *Interfaces* table, checked by a test.

## Tests

```bash
npm test                               # unit and integration tests, with a Podman stub
REAL_PODMAN=1 npm run test:podman      # the same boundaries against real rootless Podman
npm run typecheck && npm run lint:style
```

The Podman stub runs commands on the host without isolation: it tests the plumbing, not the
sandbox.

## How this was built

The architecture, security model and design rules are mine. Most of the implementation was
written by Claude (Anthropic) under my direction and review; commit authorship reflects that. The
codebase is also the test subject for [archscan](https://github.com/akshaybadola/archscan), a tool
I built for cheaper human oversight of AI-written code.

## License

TBD
