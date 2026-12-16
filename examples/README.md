# Examples

## Configs (`configs/`)

Each file is a complete `harness.config.yaml` for one kind of use. Copy one, fill in the key, and start:

```bash
cp examples/configs/coding-agent.yaml harness.config.yaml && $EDITOR harness.config.yaml && npm start
```

| Config | What it sets up | Try in a chat |
|---|---|---|
| `local-llama.yaml` | A local model through llama.cpp's OpenAI-compatible server; no cloud keys | anything; small models need short tasks |
| `coding-agent.yaml` | Your repositories under `~/src` for import and patch export, more sandbox memory and time, package registries allowed | *import code:myrepo and fix the failing test* |
| `data-analysis.yaml` | Folders under `~/data` mountable read-only at `/data`, more memory, PyPI allowed | side pane → Data & repos → pick a folder, then *plot monthly revenue from /data/sales/2026.csv* |
| `scheduled.yaml` | The `scheduler` and `notify` plugins on | `/schedule weekdays 09:00 --missed skip summarize what changed in /work since yesterday` |
| `python-plugin.yaml` | The two example plugins below loaded from `examples/plugins` | the 📝 Scratchpad button; *call py_slow with n=5* |

The minimal setup (one provider, defaults everywhere) is `harness.config.minimal.yaml` in the repository root.
Every option: `harness.config.example.yaml`. Setup by task: `docs/CONFIG_GUIDE.md`. Check a config you edited
by hand: `npm run config:check -- <file>`.

## Plugins (`plugins/`)

| Plugin | Shows |
|---|---|
| `echo-py` | A process plugin in Python, stdlib only, over JSON lines (`docs/PLUGIN_PROTOCOL.md`): READ and ACT tools, progress and cancel, kernel RPC calls, an event subscription, a system-prompt fragment. Any language works the same way |
| `scratchpad` | The UI extension API (`docs/UI_CONTRACT.md`): a side-pane panel opened from a composer button, with notes attached to the next message |

Start your own plugin from a copy of either, put its folder in a directory listed in `pluginDirs`, and add its id
to `plugins.enabled`.
