# coding

Working rules and modes for the **coding agent** in the sandbox (`code-exec`, `sandbox-files`,
`sandbox-git`). Other agents (discovery, trainer) are untouched: switch the plugin off in a
workspace (`{"agent-loop": {"disabled": ["coding"]}}`) or leave it out of `sessionPlugins`.

It adds three things to the system prompt, none built from tool output or model text:

1. **Core rules** (always, before the tool catalogue): do what was asked and stop; start at once
   when it is clear or cheap to redo, ask first only when it is expensive and ambiguous; ask
   (once, all questions together, with `ask_user`) for what only the user knows instead of
   searching the files; keep a checklist and findings in a notes file; do not repeat a call; read
   narrowly; report only drafts, results, changes of direction and blockers.
2. **A presence line** inside the rules: *the user is present* (the newest event that started the
   run is a user message) or *unattended run, do not ask, state your reading, stop before anything
   that cannot be undone* (it was an inject by a schedule, a task or another plugin). Read from the
   chat's log when the system prompt is built, so a chat that alternates gets a new `system`
   event at each change. An inject by a channel plugin such as Telegram also counts as unattended.
3. **One playbook per mode**, shown only while the chat is in that mode: `work`, `orient`, `plan`,
   `discuss`, `verify`.

## Modes (suggestions in the manifest)

| mode | what it is for | limits |
|---|---|---|
| `work` | any task; decides the shape first (question, command to run, change, overview) | none |
| `orient` | lay of the land of a repo or data, not a change | `callBudget: 12` |
| `plan` | a plan or design before any change | `tiers: [READ]` |
| `discuss` | talk it through; nothing changes until the user says go | `tiers: [READ]` |
| `verify` | check and report; change nothing | `callBudget: 12` |

Modes are on only when agent-loop's `modes.default` names one. Change a budget without copying
the mode: `modes.budgets: {orient: 20}`. `plan`, `discuss` and `verify` rely on the user (or the
router) choosing them; the harness enforces read-only through `tiers`, and `verify` has no
read-only tier because it must run tests.

## Config (`plugins.config.coding`)

| key | meaning |
|---|---|
| `notesFile` | the notes file named in the rules (default `/work/NOTES.md`) |
| `overrides` | read `<data folder>/context.md` instead of the shipped texts |

`context.md` sections: `## general` (the core rules; `{presence}` and `{notes}` are filled in),
`## attended`, `## unattended`, and `## playbook: <id>` for `work`, `orient`, `plan`, `discuss`,
`verify` (a `## playbook: <id>` line is added for you). Each section is cut at 8000 characters;
unknown and repeated sections are logged and skipped. The file is re-read when it changes.

## With the agent-loop `focus` setting

```yaml
plugins:
  config:
    agent-loop:
      modes: { default: work, budgets: { orient: 12 } }
      focus:
        plugins: [coding]        # focus mechanics only in chats where coding is on
        hideFromWindow: true     # needs llm.contextWindows for models that do not report one
        duplicateReads: true
        gracefulStop: true
        hideNotice: >-
          Older tool results are now hidden to save context; their stubs show what each was.
          Check /work/NOTES.md before reading anything again; re-read only what you need verbatim.
    llm:
      contextWindows: { "<model id>": 131072 }
    coding: { overrides: true }
```
