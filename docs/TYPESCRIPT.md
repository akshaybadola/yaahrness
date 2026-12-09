# TypeScript

The port is incremental: `.js` and `.ts` live side by side. Node (>= 22.18) runs `.ts` by
stripping types, so there is **no build step and no `dist/`**. Only erasable syntax is allowed
(`erasableSyntaxOnly`): no `enum`, `namespace`, parameter properties or `import =`.

| file | role |
|---|---|
| `sdk/types.ts` | shared types: branded ids (`SessionId`, `PluginId`, `CallId`, `OwnSessionId`), `Actor`, `LogEvent`, `Decision`, `Policy`, `ToolSpec`, `Capabilities`, `Manifest`, the plugin API `PluginApi` (`k`) |
| `sdk/services.ts` | service contracts (`SandboxService`, `EgressService`, `LlmService`, `NotifyService`, `BudgetService`, `ApprovalModesService`, `AgentService`, `SchedulerService`) and the `Services` registry that types `k.services.provide/get/optional` |
| `sdk/ui.ts` | browser side: `UiApi` (`ctx.api`), the ctx of each ui extension point, `CommandCtx` |
| `tsconfig.ui.json` | plugin ui modules (`plugins/*/ui/**/*.ts`, DOM lib); the kernel's assets route serves them type-stripped |
| `tsconfig.web.json` | ui-web's React app (`plugins/ui-web/web/src`, compiled by Vite; `jsx: react-jsx`, DOM lib); app-side types in `web/src/types.ts`, `UiApi` shared with plugin ui modules through `sdk/ui.ts` |
| `sdk/settings.ts` | the settings field schema (`Field`): validated by `kernel/settings.ts`, rendered by ui-web's config editor |
| `sdk/roots.ts` | named host roots (`parseRoots`, `insideRoot`, `checkRelative`): sandbox-podman's data folders and sandbox-git's repos |
| `sdk/grants.ts` | `isTrustedGrant` (type guard): the one definition of a trusted grant, used by the kernel, approvals and guard |
| `tsconfig.json` | strict settings; type-checks `.ts` files (`npm run typecheck`) |
| `tsconfig.tcb.json` | the trusted computing base, still mostly `.js`, checked with `checkJs` |
| `tsc-baseline.json` + `scripts/typecheck.mjs` | ratchet: `npm run typecheck:tcb` fails if any TCB file gains errors; after fixing some, `npm run typecheck:tcb -- --update` |

Order: TCB first (decision core → approvals → confinement → edges), then the rest; new code is
written in TypeScript. Imports keep their extension (`'../sdk/grants.ts'`).

In JS files, use the types from JSDoc:

```js
/** @param {import('../sdk/types.ts').SessionId} session */
```

## Progress

| step | files | state |
|---|---|---|
| 0 tooling | tsconfig, ratchet, `sdk/types.ts` | done |
| 1 shared | `sdk/grants.ts` (`isTrustedGrant`, `GrantCache`) | done |
| 2 decision core | `kernel/caps.ts`, `tools.ts` (`decide()`), `log.ts`, `session-grants.ts`, `rpc.ts`, `remote.ts` | done |
| 3 approvals | `plugins/approvals/index.ts`, `plugins/guard/index.ts` | done |
| 4 confinement | `kernel/netproxy.ts`, `confine.ts`, `plugins.ts` (`hosts` comes with the bwrap-hosts change) | done |
| 5 edges | `kernel/guard.ts`, `auth.ts`, `settings.ts` (the auth/config routes stay in `routes.js` until step 6) | done |
| 6a kernel | every file in `kernel/` (index, routes, hosts, procplugin, host/*, serve, deps, logger, util, errors, configfile, router, sandboxenv, secrets) | done: the TCB ratchet is at 0 errors |
| 6b plugins | `sdk/services.ts` + typed `PluginApi`; `.ts` ui assets (kernel strips types); sandbox group: sandbox-podman, sandbox-egress, code-exec, sandbox-files, sandbox-git, sandbox-console (server and `ui/` modules; in the TCB ratchet) | sandbox group done |
| 6b plugins (rest) | llm, notify, agent-loop, scheduler, trajectory, ui-web (server part), with their `ui/` modules; `Kernel.api()` returns `PluginApi` (the kernel's API object is checked against the type plugins see) | done |
| 6c ui-web | React app (separate Vite build): `tsconfig.web.json`; non-React modules (api, events, session, commands, builtins, extensions, toasts, storage, exportImport, pricing, markdown, images); components main, Mount, PluginEvent, Icon, Markdown, Toasts, Requests, tools/ToolCard, config/ConfigEditor, config/fields | in progress: App next |

## Typing a plugin

```ts
import type { PluginApi } from '../../sdk/types.ts'

interface Config { cpus: number; memory: string }   // mirrors plugin.json settings

export default {
  setup(k: PluginApi<Config>) {
    const sandbox = k.services.get('sandbox')   // SandboxService: checked against the contract
    k.services.provide('egress', impl)          // impl must satisfy EgressService
  },
}
```

`PluginApi` is typed as in process (synchronous `log.*`, `services.*`). A plugin that may run in
a plugin host `await`s every `k` call: there they return promises. Service methods that a
provider implements synchronously are `Awaitable<T>` in the contract for the same reason.

Policies get `settingsOf(owner)` (the plugin's own view, never used to loosen a check) and
`configOf(owner)` (the operator's `plugins.config.<id>`, which may).
