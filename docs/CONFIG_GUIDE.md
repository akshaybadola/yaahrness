# Configuration guide

How to set up yaahrness for what you want to do. Each section is one task: the YAML to add, and where the
same setting lives in the UI. The full option list with help text is `harness.config.example.yaml`; the
reference behind it is `docs/CONFIGURATION.md`.

- [How configuration works](#how-configuration-works)
- [Pick a model provider](#pick-a-model-provider)
- [Run code in the sandbox](#run-code-in-the-sandbox)
- [Let the sandbox reach the network](#let-the-sandbox-reach-the-network)
- [Give the agent your data](#give-the-agent-your-data)
- [Let the agent work on your repositories](#let-the-agent-work-on-your-repositories)
- [Decide what the agent may do without asking](#decide-what-the-agent-may-do-without-asking)
- [Save a per-project setup](#save-a-per-project-setup)
- [Turn plugins on and off](#turn-plugins-on-and-off)
- [Schedule prompts and get notified](#schedule-prompts-and-get-notified)
- [Add plugins from other folders](#add-plugins-from-other-folders)
- [Make plugin confinement mandatory](#make-plugin-confinement-mandatory)
- [Reach the UI from another machine](#reach-the-ui-from-another-machine)

Ready-made configs for common setups are in `examples/configs/`.

## How configuration works

Everything lives in one file, `harness.config.yaml` in the repository root, API keys included. Start from
`harness.config.minimal.yaml`. The harness sets the file to mode 0600 at start; `.gitignore` keeps it out of
git.

Three places can set an option, and the later one wins:

```
built-in default  <  harness.config.yaml  <  shell variable (OPENAI_API_KEY=… npm start)
```

Most options can also be edited under **⚙ Settings → Config**. Each option there shows its YAML path and its
shell variable. Options that decide what runs on the host (plugin folders, trust, `runArgs`, the podman binary)
are marked *edit by hand only*: the UI and API refuse them, so a compromised browser tab cannot change them.

The kernel ignores keys it does not know, so check hand-written YAML for typos:

```bash
npm run config:check                  # unknown key plugins.config.sandbox-git.rootz (did you mean roots?)
```

`HARNESS_CONFIG` points at another config file and `HARNESS_HOME` at another data folder (default
`harness-data/`: chats, logs, workspaces).

## Pick a model provider

Built-in providers: `openai` (and anything OpenAI-compatible), `anthropic`, `gemini`, `azure`. Configure one
or more; the model picker in the chat shows each configured provider's `model` and `models`.

```yaml
plugins:
  config:
    llm:
      providers:
        anthropic:
          key: sk-ant-...
          model: claude-sonnet-5-5
          models: [claude-opus-5-5, claude-haiku-5-5]   # extra choices in the picker
    agent-loop:
      defaultProvider: anthropic       # for clients that send none (the web UI always sends one)
```

A local model through llama.cpp, vLLM or Ollama uses the `openai` provider:

```yaml
        openai:
          endpoint: http://127.0.0.1:8080/v1   # llama-server --jinja (tool calls need it)
          key: none
          model: local
```

Small local models tend to wander on long tool chains: cap them with `agent-loop.maxSteps`. To keep keys out
of the file, leave `key` empty and set the variable shown next to it in `harness.config.example.yaml` (for
example `OPENAI_API_KEY`).

UI: ⚙ Settings → Config → Provider.

## Run code in the sandbox

The agent runs code only inside a rootless Podman container, one per chat, with no network unless you allow
domains (next section). Build the image once:

```bash
npm run sandbox:build                  # Python 3, Node 22, git and common tools
npm run sandbox:check                  # what a custom image is missing
```

Limits per container (defaults shown):

```yaml
plugins:
  config:
    sandbox-podman:
      memory: 2g
      cpus: "2"
      timeoutMs: 60000                 # per command; maxTimeoutMs caps what the agent may ask for
      idleMs: 1800000                  # stop an idle container after 30 min (files stay)
```

Without Podman the chat still works, and tool calls that need the sandbox fail with
`'podman' was not found on PATH`. A GPU is passed per workspace (`limits.gpus: "all"`, see workspaces below) through
the CDI device in `gpuDevice` (`nvidia-ctk cdi generate`).

UI: ⚙ Settings → Config → Sandbox.

## Let the sandbox reach the network

Containers have no direct network. Outbound traffic goes through an allowlist proxy; only listed domains are
reachable. The first list comes from the config:

```yaml
plugins:
  config:
    sandbox-egress:
      allow: [pypi.org, files.pythonhosted.org, registry.npmjs.org, "*.githubusercontent.com"]
```

After the first start the list lives in `harness-data/plugins/sandbox-egress/allow.txt` (one domain per line,
`*.x.com` = subdomains only). When the agent needs another domain it asks with `egress_allow`, and you approve
or refuse a card in the chat.

Keep the list short: every allowed domain that accepts uploads (pastebins, file hosts, your own server) is a
way to move data out.

## Give the agent your data

Data folders are mounted read-only into a chat's sandbox at `/data/<folder>`. You choose which roots may be
offered, then pick folders per chat:

```yaml
plugins:
  config:
    sandbox-podman:
      mountRoots:
        - { name: datasets, path: ~/data }
        - { name: papers, path: ~/papers }
```

In a chat: side pane → **Data & repos** → a root → a folder. Nothing outside the roots can be mounted, and the
folder holding `harness-data/` or the config file never is, even under a root such as `~`.

## Let the agent work on your repositories

The agent imports a branch into its sandbox as a fresh clone (no hooks, nothing else from your disk), works
there, and hands back a patch that you apply as a new branch.

```yaml
plugins:
  config:
    sandbox-git:
      roots:
        - { name: code, path: ~/src }  # code:myrepo is ~/src/myrepo
```

In a chat: "import code:myrepo and fix the failing test" → approve the import card → the agent exports its work
→ review the card → **Apply** creates `agent/<id>` in your repository:

```bash
git -C ~/src/myrepo log main..agent/<id>      # review, then merge as usual
```

## Decide what the agent may do without asking

Tools have three tiers: `READ` tools always run, `ACT` tools ask unless you allow them, `APPROVE` tools always
ask. The tools mode is chosen per chat (the selector next to the message box):

| Mode | ACT tools |
|---|---|
| off | no tools offered |
| ask | a card for each call (default) |
| auto | run without asking |

A card's **Always allow** remembers that tool for the chat; **Allow all <plugin>** covers one plugin's tools.
For longer unattended work, a **mandate** pre-approves an envelope of calls (which tools, which arguments) at the
start of a chat, and the kernel refuses anything outside it: see `plugins/mandates/README.md`. Daily budgets and
per-plugin approval modes come from the `guard` plugin (off by default).

## Save a per-project setup

A workspace stores what a project needs, so a new chat does not start from scratch: data folders, imported
repositories, sandbox limits, extra egress domains and the plugins switched on. Create one from the
**Workspace** panel in a chat, then pick it for later chats. Settings: `plugins/workspace/README.md`.

## Turn plugins on and off

`plugins.enabled` lists every plugin to run. Without it, the plugins whose manifest does not say
`"default": false` run. Off by default: `scheduler`, `notify`, `guard`, `tasks`, `sandbox-console`.

```yaml
plugins:
  enabled: [agent-loop, approvals, code-exec, coding, llm, mandates, sandbox-egress, sandbox-files,
            sandbox-git, sandbox-podman, slots, trajectory, ui-web, workspace, scheduler, notify]
```

UI: ⚙ Settings → Plugins (writes the same list). For one run: `HARNESS_PLUGINS=llm,agent-loop,ui-web npm start`.
Plugins can also be switched off per chat in the sidebar without changing the config.

## Schedule prompts and get notified

Enable `scheduler` (and `notify` for messages), as above. Then in a chat:

```
/schedule in 20m check the training log and summarize
/schedule weekdays 09:00 --missed skip summarize what changed in /work since yesterday
/schedules                                   # list; /unschedule <id> cancels one
```

A job carries no permissions of its own: it runs with the chat's tools mode and mandate. Details:
`plugins/scheduler/README.md`, `plugins/notify/README.md`.

## Add plugins from other folders

Plugins outside `plugins/` load from `pluginDirs` and run out of process (a plugin host for Node plugins, a
child process for other languages), with only the capabilities and secrets their manifest declares:

```yaml
pluginDirs: [~/src/my-plugins, examples/plugins]
plugins:
  enabled: [..., my-plugin]
```

`plugins.trusted` lists folders whose plugins run in-process with full kernel rights; keep it to `plugins`.
Writing a plugin: `docs/PLUGIN_CONTRACT.md` (Node), `docs/PLUGIN_PROTOCOL.md` (any language over JSON lines),
and `examples/plugins/` (`echo-py` in Python, `scratchpad` in Node with a UI panel).

## Make plugin confinement mandatory

Out-of-process plugins run under bubblewrap (`apt install bubblewrap`). By default (`confine.mode: auto`) a
plugin runs **unconfined, with a log warning**, when bubblewrap is missing or blocked (as on Ubuntu 24.04 with
AppArmor's unprivileged user-namespace restriction). Once bubblewrap works on your machine, refuse to start
without it:

```yaml
plugins:
  confine:
    mode: bwrap                        # bubblewrap or nothing
    require: process                   # refuse to start with weaker confinement (strict: stricter still)
```

Why it matters and what each level allows: `docs/SECURITY.md`.

## Reach the UI from another machine

The API runs code, so it listens on `127.0.0.1` only. The safe way to use it remotely is an SSH tunnel:

```bash
ssh -L 8787:127.0.0.1:8787 yourhost   # then open the login link with localhost:8787
npm run login -- --port 8787 --host localhost   # a new login link
```

Binding elsewhere (`server.host`, `ALLOWED_HOSTS`) needs a firewall and a TLS proxy in front; read the API
section of `docs/SECURITY.md` first.
