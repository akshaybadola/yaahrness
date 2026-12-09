# TypeScript

The port is done: the repo's code is TypeScript (tests and scripts stay `.mjs`). Node (>= 22.18)
runs `.ts` by stripping types, so there is **no build step and no `dist/`**. Only erasable syntax is allowed
(`erasableSyntaxOnly`): no `enum`, `namespace`, parameter properties or `import =`.

| file | role |
|---|---|
| `sdk/types.ts` | shared types: branded ids (`SessionId`, `PluginId`, `CallId`, `OwnSessionId`), `Actor`, `LogEvent`, `Decision`, `Policy`, `ToolSpec`, `Capabilities`, `Manifest`, the plugin API `PluginApi` (`k`) |
| `sdk/services.ts` | service contracts (`SandboxService`, `EgressService`, `LlmService`, `NotifyService`, `BudgetService`, `ApprovalModesService`, `AgentService`, `SchedulerService`) and the `Services` registry that types `k.services.provide/get/optional` |
| `sdk/ui.ts` | browser side: `UiApi` (`ctx.api`), the ctx of each ui extension point, `CommandCtx` |
| `tsconfig.ui.json` | plugin ui modules (`plugins/*/ui/**/*.ts`, `examples/plugins/*/ui/**/*.ts`, DOM lib); the kernel's assets route serves them type-stripped |
| `tsconfig.web.json` | ui-web's React app (`plugins/ui-web/web/src`, compiled by Vite; `jsx: react-jsx`, DOM lib); app-side types in `web/src/types.ts`, `UiApi` shared with plugin ui modules through `sdk/ui.ts` |
| `sdk/settings.ts` | the settings field schema (`Field`): validated by `kernel/settings.ts`, rendered by ui-web's config editor |
| `sdk/roots.ts` | named host roots (`parseRoots`, `insideRoot`, `checkRelative`): sandbox-podman's data folders and sandbox-git's repos |
| `sdk/grants.ts` | `isTrustedGrant` (type guard): the one definition of a trusted grant, used by the kernel, approvals and guard |
| `tsconfig.json` | strict settings; type-checks the server side, examples, test fixtures and `vite.config.ts` (`npm run typecheck`) |
| `tsconfig.tcb.json` | the trusted computing base (every file `.ts`; the ratchet below is at 0 errors) |
| `tsc-baseline.json` + `scripts/typecheck.mjs` | ratchet: `npm run typecheck:tcb` fails if any TCB file gains errors; after fixing some, `npm run typecheck:tcb -- --update` |

New code is written in TypeScript. Imports keep their extension (`'../sdk/grants.ts'`). A plugin's
`entry` defaults to `index.js`: a TypeScript plugin names `"entry": "index.ts"` in its manifest.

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
| 6c ui-web | React app (separate Vite build, `plugins/ui-web/web/src`): every module `.ts`/`.tsx`, checked by `tsconfig.web.json`; app types in `web/src/types.ts`, `/config` view in `web/src/config/view.ts` | done: no JS left in the web app |
| 6d plugins outside the repo | the trainer repo's train-ops and trainer-console (server and `ui/`), typed against `sdk/` through a `paths` mapping (below); `k.tools.dispatch` typed as the `tool_result` payload (`DispatchResult`) | done (trainer 0.4.5) |
| 6e the rest | `examples/plugins/scratchpad` (and its panel), the test fixtures in `tests/fixtures/plugins`, `vite.config.ts`; outside the repo: the plugins repo (jupyter, notify-desktop, fs-attach's `/attach` module) and discovery's `ui/` | done |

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

`k.tools.dispatch` returns the logged `tool_result` payload (`DispatchResult`: `ok`, `content`,
`denied?`, `aborted?`), not a tool's own `ToolResult`: test `ok`, never `isError`.

## Style gate

`npm run lint:style` (tests/style.gate.mjs) checks `.ts`/`.tsx` like JavaScript: prettier, an
`Example:` in the header comment, a doc comment on every named function, one statement per line,
braces after `if`/`for`/`while`. It parses TypeScript after `tests/ts-erase.mjs` blanks the types
(TypeScript compiler AST; lines and columns unchanged), so a doc comment must sit directly above
its function: put a type declaration above the comment, not between comment and function.
`tests/ts-erase.test.mjs` (in `npm test`) checks that every TypeScript file erases to JavaScript
with the same tokens as Node's own type stripping.

## Plugins in other repos

Type-only imports are erased when Node strips types, so a plugin in another repo needs the harness
only for `tsc`. Map a module name to the SDK in its own tsconfig (same strict flags as ours):

```ts
import type { PluginApi } from '@harness/sdk'        // sdk/types.ts
import type { PanelCtx } from '@harness/sdk/ui.ts'   // browser modules
```

```jsonc
// <repo>/tsconfig.json
"paths": { "@harness/sdk": ["./.harness/sdk/types.ts"], "@harness/sdk/*": ["./.harness/sdk/*"] },
"typeRoots": ["./.harness/node_modules/@types"]
```

`.harness` is a git-ignored link to a harness checkout that the repo's type-check script points
at `$HARNESS` and then runs the harness's own `tsc` (example: the trainer repo's
`harness/scripts/typecheck.mjs`). Limit: Node does not strip types under `node_modules`, so a
plugin distributed through npm ships compiled `.js`.
