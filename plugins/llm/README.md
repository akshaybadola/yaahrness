# llm
Chat-completion provider access (Azure OpenAI, OpenAI, Claude on Azure) as the service `llm`. No other plugin talks to a model API.

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `llm` | `stream({provider, model, effort, temperature, messages, tools, signal})` → async iterator of `{content, reasoning}` deltas, then one final `{toolCalls:[{id,name,arguments}], thinkingBlocks, usage}`. `messages`/`tools` are OpenAI-style; assistant messages may carry `thinking_blocks`. Throws on upstream errors; aborting `signal` cancels the request. `status()` → provider readiness |
| uses (service) | – | |
| route | `GET /api/llm/config` | auth none. `{azure:{ok,missing,endpoint,model,models}, openai:{…}}`; never returns keys |
| tools / policies / context | – | |
| events | – | subscribes to and logs nothing; the agent loop writes the `assistant` events |
| config / env | `AZURE_API_ENDPOINT AZURE_API_KEY AZURE_API_VERSION AZURE_API_MODEL AZURE_API_MODELS` `OPENAI_API_ENDPOINT OPENAI_API_KEY OPENAI_API_MODEL OPENAI_API_MODELS` `AZURE_ANTHROPIC_MODELS AZURE_ANTHROPIC_ENDPOINT AZURE_ANTHROPIC_MAX_TOKENS` | read from the environment of the kernel process |
| files | – | |

Replace it by writing another plugin that `provides: ["llm"]` with the same `stream` contract (a test plugin does exactly that: `tests/fixtures/plugins/fake-llm`).

## Example
```js
const llm = k.services.get("llm")
for await (const d of llm.stream({ provider: "azure", messages: [{ role: "user", content: "hi" }], signal })) {
  if (d.toolCalls) break              // final item
  process.stdout.write(d.content)     // text deltas
}
```
```
GET /api/llm/config  ->  {"azure":{"ok":true,"model":"gpt-x","models":["gpt-x"]}, "openai":{"ok":false,"missing":["OPENAI_API_KEY"]}}
```

## Network: timeouts, retries, logging
Requests go through undici with these settings (plugin config; also in Configuration → llm):

| key | default | |
|---|---|---|
| `connectTimeoutMs` | `30000` | TCP + TLS connect. Node's own default is 10 s, which is what "fetch failed" on a slow network usually was |
| `headersTimeoutMs` | `300000` | until the response headers arrive (model start-up) |
| `bodyTimeoutMs` | `300000` | longest gap between streamed chunks |
| `retries` | `2` | extra attempts on connect/DNS/reset errors and HTTP 408/429/5xx, with 1 s, 3 s backoff (or `Retry-After`). A stream that has started is never retried |

`HTTPS_PROXY` / `NO_PROXY` in the kernel's environment are honoured. Every attempt is logged (`[llm]`: URL without the
query string, provider, model, message count, bytes, status, time to headers, time to first token, usage). A failure
names the URL, provider and model and carries the whole cause chain and a hint, e.g.
`POST https://x.openai.azure.com/openai/deployments/gpt-x/chat/completions (azure gpt-x, 3 messages) failed: fetch failed:
Connect Timeout Error … [UND_ERR_CONNECT_TIMEOUT] — no TCP/TLS connection within the connect timeout …`; the same text is
logged as the session's `error` event (with `chain`, `code`, `hint`).
