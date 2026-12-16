# Using the web UI

- **Chats** (left sidebar): ✎ rename, ⤓ archive, ✕ delete; **Archived** (below the list) restores or deletes archived chats. Runs live on the server, so switching chats never stops one.
- **Sending**: Enter sends; while the agent works it queues (read after the current tool step). **Ctrl/Cmd+Enter** (or ⚡ on a queued message) stops the current step and sends now.
- **Plugins** (sidebar): per-chat checkboxes for plugins that add tools or system-prompt text; unchecked ones leave the model's context from the next call.
- **Side pane**: files and PDFs opened from the chat, and plugin panels such as "Data & repos" (read-only data folders, git import/export). **Trajectories** (sidebar link) shows the chat as a timeline.
- The chat follows new output until you scroll up; **↓** jumps back to the newest message.

## Settings

⚙ **Settings** (sidebar) edits the configuration without touching files by hand. Two tabs:
- **Config:** sections on the left (General, Server, Kernel, Provider, Sandbox, Security, plus any a plugin declares), options on the right in groups (a plugin's `group` names, such as discovery's s2cache and s2refresh; click a group's title to fold it, or use Fold all / Unfold all; the choice is remembered in this browser, and a group with an error stays open). A plugin that names a section (llm → Provider, sandbox-podman and sandbox-egress → Sandbox) has *all* its options there; its Plugins card links to it. Under each option: where the config file holds it (`plugins.config.sandbox-podman.timeoutMs`) and the shell variable that overrides it (`shell: SANDBOX_TIMEOUT_MS`, with its value when set, and the unit when it differs, e.g. `SANDBOX_IDLE_MIN (minutes)`), or "no shell variable". Each shows where its value comes from: **shell** (wins; read-only here), **config file** or **default**, and how a change applies (**live**, **sandbox restart**, else a kernel restart). Security shows the options that decide what code runs (`plugins.trusted`, `plugins.confine.*`, `capabilities.*`, …) read-only: edit the file. General holds the config file location (editable; a change takes effect after a restart, optionally copying the current file; the shell's `HARNESS_CONFIG` wins), old files the harness no longer reads, the plugins on in new chats (agent-loop `sessionPlugins`; applied at once, pinned per chat on its first run) and custom variables (`env:`); Provider also holds this browser's provider, system prompt and temperature. Edits in all sections are saved together, into the config file. Secret values are shown masked.
- **Plugins:** enable or disable them, and edit the settings of plugins without a Config section with typed forms built from the `settings` schema in its `plugin.json` (docs/PLUGIN_CONTRACT.md), with the same place / shell line under each field. Raw JSON is always available.
- **Restart now** restarts the kernel in the same process (`kernel/host.ts`) and reloads the page.

A new plugin needs nothing but a `settings` block in its manifest to be configurable here.
