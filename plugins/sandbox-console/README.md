# sandbox-console

Interactive consoles for **you**, never the agent. Open `http://127.0.0.1:<port>/api/sandbox-console/` (sidebar link, or `/console newtab` in a chat), pick a chat, and open a **terminal** (xterm.js) in that chat's sandbox, or a **command box**. `/console inline` opens a small terminal in a drawer below the chat instead. `/sh <cmd>` in the composer runs one command in the chat's sandbox.

**`/console` in a chat.** `inline`: a drawer docked at the bottom of the app (the app shrinks; drag its top edge to resize, the height is remembered; ↗ moves to the page, ✕ closes). It is ephemeral: closing it, leaving the page, or losing its heartbeat (every 20 s; killed after `ephemeralIdleS`) kills the terminal. One drawer at a time; it stays while you switch chats and says whose sandbox it is. `newtab`: the console page on this chat's sandbox. A bare `/console` does what `openIn` says (Config → sandbox-console → "/console opens", applied on save). Without terminals (exec only, or xterm.js missing) `inline` falls back to the page.

**Leaving the shell** (Ctrl-D, `exit`) closes the drawer, or the terminal's tab on the page; when it was the last console of a page opened by `/console newtab`, the browser tab closes too (browsers let a script close only windows a script opened; otherwise the page stays). A terminal that was killed instead (sandbox restart, lost heartbeat, Close from elsewhere) stays open with `[exited]`, so you see that it ended. The container keeps running either way.

The agent's code runs only through `sandbox_exec` / the `bash` tool. The console's own tools (`sandbox_console_open`, `sandbox_console_exec`) are `private`: they are in no agent tool list, the kernel refuses them to every dispatcher but this plugin (agent-loop, the scheduler, other plugins), and this plugin's policy allows them only in its own session.

## Methods

| method  | when                                                                                                     | what you get                                                                                           |
| ------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `pty`   | the `sandbox` service reports `console: 'pty'` (sandbox-podman with node-pty: `npm run pty:install`)      | a real terminal: vim, tmux, htop, Ctrl-C, colours (`TERM=xterm-256color`)                              |
| `exec`  | any sandbox (also chosen with `provider: "exec"`)                                                        | a command box; each command is one `sandbox.exec`, cwd and exported variables are kept between commands |
| `tools` | `provider: "tools"` plus a `tools` block                                                                 | a command box over another plugin's tools, e.g. the trainer's VM workspaces                            |

**Exec wrapper.** Your command runs on its own line (heredocs, comments and trailing backslashes work as typed) after `cd`/`unset`/`export` lines that restore the previous state; a `trap … EXIT` writes the new cwd and environment after a nonce marker on a private fd. The state is lost (and the previous one kept, marked `cwd/env not saved`) when the command replaces the EXIT trap, closes fd 9, or its output is truncated. Cancel (Ctrl-C) resets the sandbox's processes (files kept), as a timeout would: a running exec cannot be interrupted across the plugin pipe.

**Tool-backed (trainer workspaces).** No VM terminal: the trainer stays exec only.

```json
"sandbox-console": {
  "provider": "tools",
  "tools": {
    "exec": "trainer_sandbox_exec", "list": "trainer_sandbox_list", "open": "trainer_sandbox_open",
    "close": "trainer_sandbox_close", "clean": "trainer_sandbox_clean",
    "target": "workspace", "extras": ["vm", "gpu", "timeout"]
  }
}
```

Each command is one `trainer_sandbox_exec` call; Cancel calls `trainer_sandbox_clean`. Other keys: `cmdArg` (default `cmd`), `cleanArg` (`sandbox_id`), `openArgs` (`["ref", "label"]`). The capability declaration allows dispatching `trainer_sandbox_*`; other tool sets need it extended.

**Moved from the trainer repo.** The trainer's own console is now `trainer-console`. This plugin refuses its old keys (`vm`, `timeoutS`) with a message saying so.

## Interfaces

| what              | details                                                                                                                                                                                                                                                                                                                         |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **routes**        | `GET /api/sandbox-console/` (page), `GET …/info`, `GET …/targets`, `POST …/open?target=<chat> {mode?, cols?, rows?}` (the chat in the URL: that is what lets the plugin reach it; a body `target` must match), `POST …/exec {term, cmd}` (tools: `{target, cmd, extras}`), `POST …/cancel`, `POST …/close`, `POST …/terms/:id/input {seq, data}`, `POST …/terms/:id/resize {cols, rows}`, `GET …/terms/:id/tail?after=<seq>`, `POST …/terms/:id/ping` (heartbeat of inline terminals), `GET …/term-client.js` (the browser terminal client shared by the page and the drawer), `GET …/history`, `POST …/sh?session=<chat> {cmd}`, `GET …/xterm.js`, `…/xterm.css`, `…/addon-fit.js` |
| **tools**         | `sandbox_console_open`, `sandbox_console_exec` (private, ACT)                                                                                                                                                                                                                                                                   |
| **dispatch**      | its own tools; `bash` for `/sh`; the configured tools (`trainer_sandbox_*`)                                                                                                                                                                                                                                                     |
| **policy**        | console tools allowed only in the console session, denied elsewhere; `bash` allowed only for `/sh` call ids it issued; with `autoAllow` "always allow" grants for its tools in the console session, written by the kernel through `k.approvals.grant` (capability `approvals.grant`; as `host:console` the operator must also grant it: `plugins.grants["sandbox-console"]`, see harness.config.example.json)                                                                                                                              |
| **log kinds**     | console session: `tool_call`/`tool_result` (open, each exec command), `console_input`, `console_output`; the kernel's `approval` grants; chat: the `/sh` `bash` call                                                                                                                                                                        |
| **ephemeral**     | `sandbox-console.data {term, seq, data}`, `sandbox-console.exit {term, code}` on the console session                                                                                                                                                                                                                            |
| **UI**            | `ui.link` Sandbox console, `ui.command` `/sh`, `/console`                                                                                                                                                                                                                                                                       |
| **files**         | `<dataDir>/state.json` (console session, exec consoles with their cwd/env)                                                                                                                                                                                                                                                      |

## Transport

No WebSocket: output goes out as ephemeral events on the console session's SSE stream (`/api/sessions/<id>/stream`), coalesced every 16 ms and capped at `outputRate` bytes/s (the excess is dropped and the terminal shows how much). The page numbers what it gets; after a reconnect or a gap it fetches `tail` (a 256 KB ring per terminal; older output means a screen reset). Keystrokes are batched for 8 ms, one POST in flight, pastes split into 64 KB chunks; the server writes batches in `seq` order and skips a gap after 2 s.

**Audit.** `console_input` holds what you typed (passwords too: do not type secrets into a terminal you would not want logged), `console_output` the output as plain text, capped per event; nothing shown in the alternate screen (vim, less, htop) is logged as text, only marked.

## Configuration

| key               | default           |                                                                   |
| ----------------- | ----------------- | ----------------------------------------------------------------- |
| `provider`        | `auto`            | `auto` \| `pty` \| `exec` \| `tools`                              |
| `openIn`          | `newtab`          | bare `/console`: `newtab` \| `inline` (live)                      |
| `ephemeralIdleS`  | `90`              | inline terminal without heartbeat killed after (live)             |
| `shell`           | `["bash", "-l"]`  | terminal command                                                  |
| `sessionTitle`    | `Sandbox console` | session the console is audited in                                 |
| `autoAllow`       | `true`            | your typing is your approval (only in the console session)        |
| `commandTimeoutS` | `600`             | exec consoles                                                     |
| `maxTerms`        | `8`               | open terminals                                                    |
| `outputRate`      | `524288`          | terminal output to the browser, bytes/s                           |
| `logOutputMax`    | `4000`            | characters of output text per `console_output`                    |
| `historyLimit`    | `200`             | commands replayed after a reload                                  |
| `tools`           | –                 | provider `tools`, see above                                       |

Runs in a plugin host: `"runtime": {"sandbox-console": "host:console"}` (harness.config.example.json).
