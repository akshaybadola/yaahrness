# guard

Daily budgets and per-plugin approval modes, enforced as a dispatcher policy. Generic: it knows nothing about training.

## Interfaces

| what | details |
|---|---|
| **services** | provides `budget` (`record(resource, amount, ms?)`, `status()`, `over(resource)`) and `approval-modes` (`covers(spec, kernel)`); uses `notify` (optional) for threshold warnings |
| **policy** | `guard`: budget denials first, then the tool owner's approval mode for ACT tools |
| **tools** | `guard_status` (READ): today's usage per resource against its cap, plus the approval modes |
| **subscriptions** | `assistant`, `llm_call` (token usage) |
| **route** | `GET /api/guard/status` |
| **files** | `<dataDir>/ledger.json` (usage per resource per day) |

## Budgets

- **Resources** are open strings. guard records `tokens` from the `usage` of `assistant` events and the `response.usage` of `llm_call` events. Other plugins record theirs with `budget.record(...)`; train-ops records `vm_hours`.
- **Days** are local days in `timeZone` (default Asia/Kolkata).
- **Caps:** `caps` gives the daily limit per resource. A resource without a cap is tracked but never blocks.
- **When a resource is at its cap:**
  - the tools in `deny[resource]` are refused;
  - `"*"` refuses every tool except `exempt`. The default for `tokens` is `"*"`, with status, kill, VM-stop and notify tools exempt.
- **Notifications:** sent once per resource per day, at `warnAt` and at 100%.

The defaults are development-sized: 50M tokens and 240 VM-hours per day.

## Rate limits and estimates

- `rateLimits`: `{tool: {max, perMinutes}}`, counted across all sessions (calls the policy let through). Default: `trainer_launch_run` and `trainer_train` at most 6 per 60 minutes.
- `estimates`: `{tool: {resource: amount}}`. A call is denied when today's usage plus the estimate would pass the cap, for example `{"trainer_launch_run": {"vm_hours": 2}}`.

Both apply in every approval mode.

## Approval modes

For an ACT tool, the mode comes from `approvals[owner]` in this plugin's config, else from the `approvals` key of the owning plugin's effective config.

- `allow_all` → allow.
- `always_ask` → ask, unless the user chose **Always allow** (that tool) or **Allow all <plugin>** (that plugin) earlier in the session.
- No mode → abstain.

The approvals plugin abstains for tools that `approval-modes` covers, so the session's tools mode doesn't override a plugin's setting.
APPROVE tools always ask (a kernel rule), and budget denials apply in every mode.

## Configuration

| key | default |
|---|---|
| `timeZone` | `Asia/Kolkata` |
| `caps` | `{"tokens": 50000000, "vm_hours": 240}` |
| `warnAt` | `0.8` |
| `deny` | `{"tokens": "*", "vm_hours": [trainer_vm_start, trainer_launch_run, trainer_train, trainer_sweep, trainer_retry_run, trainer_extend_ttl, trainer_prepare_data, trainer_eval]}` |
| `exempt` | `[notify, guard_status, trainer_status, trainer_vm_status, trainer_kill, trainer_vm_stop, trainer_vm_stop_force]` |
| `approvals` | `{}` |
| `rateLimits` | `{"trainer_launch_run": {"max": 6, "perMinutes": 60}, "trainer_train": {...}}` |
| `estimates` | `{}` |
