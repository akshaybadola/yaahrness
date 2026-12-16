# llm
Chat-completion provider access (Azure OpenAI, OpenAI, Claude on Azure, Google Gemini) as the service `llm`. No other plugin talks to a model API.

## Interfaces
| kind | name | details |
|---|---|---|
| provides (service) | `llm` | `stream({provider, model, effort, temperature, messages, tools, signal, onRetry?})` → async iterator of `{content, reasoning}` deltas, then one final `{toolCalls:[{id,name,arguments}], thinkingBlocks, usage}`. `messages`/`tools` are OpenAI-style; assistant messages may carry `thinking_blocks`. Throws on upstream errors; aborting `signal` cancels the request. `status()` → provider readiness |
| uses (service) | – | |
| route | `GET /api/llm/config` | auth none. `{azure:{ok,missing,endpoint,model,models}, openai:{…}, gemini:{…}, anthropic:{…}, <instance id>:{…, label, api}}`; never returns keys |
| tools / policies / context | – | |
| events | – | subscribes to and logs nothing; the agent loop writes the `assistant` events |
| config (shell variable) | `AZURE_API_ENDPOINT AZURE_API_KEY AZURE_API_VERSION AZURE_API_MODEL AZURE_API_MODELS` `OPENAI_API_ENDPOINT OPENAI_API_KEY OPENAI_API_MODEL OPENAI_API_MODELS` `AZURE_ANTHROPIC_MODELS AZURE_ANTHROPIC_ENDPOINT AZURE_ANTHROPIC_MAX_TOKENS` `GEMINI_API_KEY GEMINI_API_MODEL GEMINI_API_MODELS GEMINI_API_ENDPOINT GEMINI_INCLUDE_THOUGHTS GEMINI_MAX_OUTPUT_TOKENS` `ANTHROPIC_API_KEY ANTHROPIC_API_MODEL ANTHROPIC_API_MODELS ANTHROPIC_API_ENDPOINT ANTHROPIC_MAX_TOKENS ANTHROPIC_VERSION ANTHROPIC_THINKING_DISPLAY ANTHROPIC_CACHE ANTHROPIC_CACHE_TTL` | in the config file at `plugins.config.llm.providers`: `azure` `{endpoint, key, version, model, models, style, responsesModels, reasoningSummary, maxOutputTokens, anthropic: {endpoint, models, maxTokens, version, thinkingDisplay, cache, cacheTtl}}`, `openai` (same, no `version`/`anthropic`), `gemini` `{key, model, models, endpoint, includeThoughts, maxOutputTokens}`, `anthropic` `{key, model, models, endpoint, maxTokens, version, thinkingDisplay, cache, cacheTtl}` (native Messages API, `x-api-key`; endpoint default `https://api.anthropic.com`); named providers in `plugins.config.llm.instances` (below); each variable named here overrides its value from the shell (`AZURE_API_KEY` → `providers.azure.key`); they are `settings.fields` with `env`, all shown under Settings → Config → Provider (with the timeouts and retries below in group Advanced). Read through `k.env(name)` (`configure()` in provider.ts). `HTTPS_PROXY` stays a process variable (`settings.env`; `env:` in the config file, or the shell) |
| files | – | |

Behind the multi-user gateway (docs/MANAGED_MODE.md) a profile with `shares: [llama]` has the gateway write
`providers.openai.endpoint` (its loopback share) and `providers.openai.key` (a per-run token) for every user; the
profile's `config:` cannot set those two. The operator's own llama.cpp key never reaches the kernel.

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

## Named providers and native Anthropic

`providers.openai` is one slot, so a shared llama.cpp and your own OpenAI key cannot both use it. `plugins.config.llm.instances` adds any number of providers by id (`^[a-z][a-z0-9-]{0,30}$`, not `azure`, `openai`, `gemini`, `anthropic`); they appear in `GET /api/llm/config` and the model picker next to the built-in ones:

```yaml
plugins:
  config:
    llm:
      instances:
        vllm:   { api: openai-chat, endpoint: "https://llm.example.org/v1", key: "…", models: [qwen3, llama3], label: "My vLLM" }
        claude: { api: anthropic-messages, endpoint: "https://api.anthropic.com", key: "…", models: [claude-sonnet-5-5], maxTokens: 8000 }
```

`api` is `openai-chat` (key optional), `openai-responses`, `anthropic-messages` or `gemini-generate`; `models[0]` is the default. Optional per instance: `label`, `maxOutputTokens`, `reasoningSummary` (Responses), `maxTokens`, `version`, `cache`, `cacheTtl`, `thinkingDisplay` (Messages), `includeThoughts` (Gemini). An entry with a problem is left out and named in the log. `instances.*.key` is masked in Settings (`secretKeys`). For llama.cpp, an `openai-chat` instance reads `n_ctx` from `/props` like the built-in `openai`. The multi-user gateway writes instances for its shares and users' own endpoints (docs/MANAGED_MODE.md).

The built-in `anthropic` provider is the same Messages code that serves Claude on Azure, with `https://api.anthropic.com` and the `x-api-key` header.

## Network: timeouts, retries, logging
Requests go through undici with these settings (plugin config; Settings → Config → Provider, group Advanced):

| key | default | |
|---|---|---|
| `connectTimeoutMs` | `30000` | TCP + TLS connect. Node's own default is 10 s, which is what "fetch failed" on a slow network usually was |
| `headersTimeoutMs` | `300000` | until the response headers arrive (model start-up) |
| `bodyTimeoutMs` | `300000` | longest gap between streamed chunks |
| `retries` | `2` | extra attempts on connect/DNS/reset errors and HTTP 408/5xx. A stream that has started is never retried |
| `retries429` | `6` | extra attempts on HTTP 429 (own count, so a rate limit does not use up the error retries) |
| `retryBaseMs` / `retryMaxMs` | `1000` / `60000` | backoff: retry n waits between half and all of `min(max, base·3^(n-1))` (equal jitter, so parallel calls spread out). When the server says how long (`retry-after-ms`, `Retry-After` in seconds or as a date, else the larger of `x-ratelimit-reset-requests/-tokens`) that wait is used plus up to 1 s of jitter, capped at `retryMaxMs` |

`llm.stream({..., onRetry})`: optional callback `({status?, code?, waitMs, retry, of, hinted})` before each wait; agent-loop turns it into an ephemeral `retry` event and the web UI shows "Rate limited (HTTP 429) — retrying in N s (2/6)" under the waiting dots.

`HTTPS_PROXY` / `NO_PROXY` in the kernel's environment are honoured. Every attempt is logged (`[llm]`: URL without the
query string, provider, model, message count, bytes, status, time to headers, time to first token, usage). A failure
names the URL, provider and model and carries the whole cause chain and a hint, e.g.
`POST https://x.openai.azure.com/openai/deployments/gpt-x/chat/completions (azure gpt-x, 3 messages) failed: fetch failed:
Connect Timeout Error … [UND_ERR_CONNECT_TIMEOUT] — no TCP/TLS connection within the connect timeout …`; the same text is
logged as the session's `error` event (with `chain`, `code`, `hint`).

## Gemini
`provider: "gemini"` uses the native API (`models/<m>:streamGenerateContent?alt=sse`, key in `x-goog-api-key`), not
the OpenAI-compat layer, so thought signatures round-trip: the reply's signatures come back as one
`{type:"gemini_signatures", model, calls:{<tool_call_id>: sig}, text}` thinking block and are put back on the
matching `functionCall` parts on the next request (Gemini 3+ answers HTTP 400 without them). A call with no stored
signature (another model, an old log) gets `skip_thought_signature_validator`. Effort maps to `thinkingLevel` (3+; `minimal`
becomes `low` on Pro) or `thinkingBudget` (2.5). Tools are sent as `parametersJsonSchema` (full JSON Schema).
