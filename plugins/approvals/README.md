# approvals
The human-in-the-loop policy. `READ` tools always run, `ACT` tools need a click unless the session is in **auto** mode or the user chose **Always allow** for that tool, `APPROVE` tools are forced to pause by the dispatcher itself (this plugin cannot loosen that and does not need to be present for it to hold).

## Interfaces
| kind | name | details |
|---|---|---|
| policy | `approvals` | `check({session, spec})`: `'allow'` for READ/APPROVE (the kernel handles APPROVE), for ACT in `auto` mode, or when `approval{granted, remember:true, tool}` exists in the log; otherwise `{approve: reason}` |
| subscribes | `approval` | keeps the always-allow cache current (rebuilt from the log on demand, so it survives restarts) |
| reads | latest `user` event `payload.settings.tools` (`off`/`ask`/`auto`) | |
| routes / tools / services / context / lifecycle | – | |
| files | – | |

## Example
```
tools = "ask"  -> run_code pauses: the log gets an approval_request
POST /api/approvals/<call_id>  {"session":"<id>","granted":true,"remember":true}   -> runs now, and from now on in this chat
POST /api/approvals/<call_id>  {"session":"<id>","granted":true,"args":{"language":"python","code":"print(2)"}}
                                -> runs with the edited arguments (validated; every policy checks them again)
```

## Settings
| key | default | |
|---|---|---|
| `alwaysAllow` | `[]` | ACT tools that run without asking in every session |


## Deferring to approval modes

When another enabled plugin provides the `approval-modes` service (the **guard** plugin does), this policy abstains for every ACT tool that service `covers`. Those tools follow their plugin's `allow_all` / `always_ask` mode instead of the session's tools mode. The service is optional: without it nothing changes.
