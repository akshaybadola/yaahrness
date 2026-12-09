# echo-py (example, out-of-process, Python stdlib only)
Shows everything a process plugin can do. Protocol: `docs/PLUGIN_PROTOCOL.md`. Disabled by default; enable with `HARNESS_PLUGINS=…,echo-py` or in `harness.config.yaml` (`plugins.enabled`), and add `examples/plugins` to `pluginDirs`.

## Interfaces
| kind | name | details |
|---|---|---|
| tools | `py_echo` | tier READ, `{text}` |
| | `py_stats` | tier READ; calls kernel RPC `log.readAll` and counts events by kind |
| | `py_slow` | tier ACT, `{n}`; streams `tool.progress`, stops on `tool.cancel` |
| subscribes | `inject` | writes a `note` event via RPC `log.append` |
| context | `echo-py` | one system-prompt fragment |
| kernel RPCs used | `log.readAll`, `log.append`, notifications `tool.progress`, `log` | |
| services / routes / policies / lifecycle | – | not available to process plugins in protocol v1 |
| env | `HARNESS_PLUGIN_ID` and a minimal `PATH/HOME/LANG` | no secrets are passed |
