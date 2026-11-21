# code-exec
Gives the agent the sandbox: `run_code` (python, js, jsx, ts, tsx, react) and `bash`, both inside the single sandbox image. Contains no isolation logic of its own.

## Interfaces
| kind | name | details |
|---|---|---|
| requires (service) | `sandbox` | `writeFile`, `exec`, `readFile`, `health`, `capabilities` only (any backend that implements the contract) |
| uses (service, optional) | `egress` | only to describe the allowed domains to the model |
| tools | `run_code` | tier **ACT**. `{language, code, timeout_seconds?}` → exit code, stdout, stderr, changed files; `data:{stdout,stderr,exitCode,durationMs,files,truncated,timedOut}`; live output via `progress` |
| | `bash` | tier **ACT**. `{command, timeout_seconds?}` |
| routes | `GET /api/code-exec/health` | auth none. sandbox health |
| | `GET /api/code-exec/file?session=&path=&token=` | auth **query**. serves a workspace file with CSP `sandbox`, `nosniff`, ≤10 MB, mime allowlist, no traversal/symlink escape |
| context | `code-exec` | tells the model about the sandbox's workdir (from `sandbox.capabilities()`), installed packages, the allowed domains (live from `egress.list()`) and `egress_allow` |
| ephemeral emitted | `progress` | `{call_id, stream, text}` |
| events / policies / lifecycle | – | |
| files | `runtimes.json` | language → file name + argv |

`react` bundles the component with esbuild into one HTML file in the workdir; the UI shows it in a sandboxed iframe.

## Example
```
run_code {"language":"python","code":"import matplotlib.pyplot as plt\nplt.plot([1,2,3])\nplt.savefig(\"p.png\")"}
  -> "exit code: 0 ... --- files written/changed ---\np.png (12345 bytes)"
bash     {"command":"pip install requests && python -c \"import requests\""}
```

## Settings
| key | default | |
|---|---|---|
| `tools` | `["run_code", "bash"]` | tools offered; drop `bash` to keep sandbox-files rules hard |
| `modelCap` | 8000 | characters of stdout/stderr shown to the model |
