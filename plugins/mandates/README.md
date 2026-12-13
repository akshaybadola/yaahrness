# mandates
The agent- and UI-facing side of mandates: envelopes of tool calls the user approves once, at the start of a chat, so those calls run without a card. The enforcement is the kernel's (`kernel/mandates.ts`, SECURITY.md finding R); this plugin only drafts and draws.

## Interfaces
| kind | name | details |
|---|---|---|
| tool | `mandate_propose` | READ. `{title, hours?, commit?, rules}`: checks that each rule names a registered tool and returns the draft as `data.draft`. Grants nothing and cannot reach this chat: the card's button posts it to `POST /api/mandates`, which makes a NEW chat for it |
| context | `mandates` | when the chat has an active mandate: its title, expiry and what is left per rule, from the kernel's `mandate` / `mandate_use` events |
| contributes | `ui.toolcard` (`mandate_propose`: the draft as YAML and "Start chat with this mandate"), `ui.renderer` (`mandate` events: the approval card with Approve and Reject, values that can only be lowered), `ui.panel` (`mandates`: the chat's mandate, usage, Revoke) | |
| reads | the chat's `mandate` and `mandate_use` events; `k.tools.list()` (capability `inspect: tools`) | |
| routes / services / policies / lifecycle | – | |
| files | `ui/` browser modules | |

## Example
```
You:    "Run lr 1e-5 and 2e-5 for 3 seeds, retry once on failure, I'm away until tonight."
Agent:  mandate_propose {title: "lr sweep", hours: 10, rules: [{tool: "trainer_train", maxCalls: 6, envelope: {…}}]}
Card:   [Start chat with this mandate]  ->  new chat, proposal card  ->  Approve  ->  first message
```
Approving works only before the agent has acted in the chat, and an approved mandate can only be narrowed (docs/SECURITY.md).
