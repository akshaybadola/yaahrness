/**
 * Shared types for the harness kernel and plugins.
 *
 * Type-only module: Node strips it at run time (erasable syntax only: no enums, namespaces or
 * parameter properties). Import with `import type { … } from '../sdk/types.ts'`.
 * JS files reference it from JSDoc: `@param {import('../sdk/types.ts').SessionId} s`.
 *
 * Branded ids: a plain `string` does not convert to `SessionId` without going through a function
 * that checks it (the `as` casts live in the kernel, next to the check). That is what stops a
 * chat id ending up where a console session id belongs.
 *
 * Example:
 *   import type { PluginApi } from '../../sdk/types.ts'
 *   export default { setup(k: PluginApi<{ timeoutS: number }>) { k.config.timeoutS } }
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ServiceName, Services } from './services.ts'

declare const brand: unique symbol
/** A string that is known to be a `B` (made only by code that checked it). */
export type Brand<T, B extends string> = T & { readonly [brand]: B }

export type SessionId = Brand<string, 'SessionId'>
export type PluginId = Brand<string, 'PluginId'>
export type CallId = Brand<string, 'CallId'>
export type ToolName = Brand<string, 'ToolName'>
/** A session the given plugin created (its header's actor), e.g. a console's own session. */
export type OwnSessionId<P extends string = string> = SessionId & { readonly __owner: P }

/**
 * Who an event or call is recorded as. Stamped by the kernel, never taken from arguments
 * (finding D): `user` (routes), `kernel` (trusted grants), `system`, or a plugin id / a name the
 * plugin may act as (`capabilities.events.actor`).
 */
export type Actor = 'user' | 'kernel' | 'system' | PluginId

// ---------------------------------------------------------------- log

/** Kinds only the kernel and core routes write (finding C). */
export type ReservedKind =
  | 'session'
  | 'user'
  | 'assistant'
  | 'approval'
  | 'approval_request'
  | 'tool_call'
  | 'tool_result'
  | 'llm_call'

export interface LogEvent<P = Record<string, unknown>> {
  readonly seq: number
  readonly ts: number
  readonly session: SessionId
  readonly kind: string
  readonly payload: P
  readonly parent?: number | null
  readonly actor: Actor
  /** The plugin whose API call wrote the event (kernel-stamped). */
  readonly origin?: PluginId
  readonly v?: number
}

/** `approval` payload. Trusted only when the event's actor is `user` or `kernel`. */
export interface ApprovalPayload {
  call_id: CallId | null
  granted: boolean
  remember?: boolean
  tool?: ToolName
  /** "Allow all tools of this plugin" (session-wide). */
  plugin?: PluginId
  by?: PluginId | 'system'
  reason?: string
}

export type TrustedGrant = LogEvent<ApprovalPayload> & {
  readonly kind: 'approval'
  readonly actor: 'user' | 'kernel'
}

export interface SessionSummary {
  id: SessionId
  title?: string
  [k: string]: unknown
}

// ---------------------------------------------------------------- tools & decisions

export type Tier = 'READ' | 'ACT' | 'APPROVE'

export interface ToolCall {
  id: string
  name: string
  args: Record<string, unknown>
}

/** What a tool's run() returns (a plain string means `{content}`). */
export interface ToolResult {
  content?: string
  isError?: boolean
  denied?: boolean
  aborted?: boolean
  /** structured data next to the text (kept in the log, not shown to the model) */
  data?: unknown
}

/**
 * What the dispatcher returns (`k.tools.dispatch`): the payload of the logged `tool_result`. Not a
 * tool's own `ToolResult`: a failure is `ok: false` (a tool's `isError`, a throw, a refusal, an
 * unknown tool), `denied` when a policy or a person refused it, `aborted` when it was cancelled.
 */
export interface DispatchResult {
  call_id: string
  ok: boolean
  content: string
  data?: unknown
  aborted?: true
  truncated?: boolean
  /** blob with the full content when `truncated` */
  full_ref?: string
  denied?: true
  duration_ms: number
}

/** Second argument of a tool's run(). */
export interface ToolContext {
  session: string
  callId: string
  /** aborted on cancel or timeout */
  signal: AbortSignal
  actor: string
  /** progress for the UI (ephemeral, not logged) */
  emit(o: Record<string, unknown>): void
}

export type ToolRun = (
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Awaitable<ToolResult | string | null | undefined>

export interface ToolSpec {
  name: string
  description?: string
  tier?: Tier
  /** JSON Schema for args (validated by the kernel). */
  parameters?: Record<string, unknown>
  /** Only callable by the owning plugin (`caller` check). */
  private?: boolean
  timeoutMs?: number
  /**
   * A named slice of the owning plugin's tools (`<plugin>.<toolset>`): the unit a chat can switch
   * on or off and a mode selects. Declared in the plugin's manifest `toolsets`; a tool without
   * one belongs to the plugin as a whole. It decides what the model is shown, not what it may do:
   * approvals and policies apply to every call.
   */
  toolset?: string
  run: ToolRun
}

/** A registered tool as policies see it (owner stamped by the kernel). */
export interface ToolInfo {
  readonly name: string
  readonly description: string
  readonly tier: Tier
  readonly owner: string
  readonly parameters: Record<string, unknown>
  readonly private?: boolean | undefined
  readonly toolset?: string | undefined
}

/** A toolset a plugin's manifest declares (`toolsets: {id: about}`). */
export interface ToolsetInfo {
  readonly plugin: string
  readonly id: string
  readonly about: string
}

/**
 * A mode: which toolsets the model is shown, which plugins are left out and which playbook is
 * added. `toolsets` entries are `<plugin>.<toolset>`; `off` entries are plugin ids. A mode only
 * narrows what the chat's own plugin and toolset switches leave on.
 */
export interface ModeDef {
  readonly when: string
  readonly toolsets: readonly string[]
  readonly off: readonly string[]
  readonly playbook?: string | undefined
  /** tool tiers the mode offers (unset: all); `['READ']` makes it read-only */
  readonly tiers?: readonly Tier[] | undefined
  /** most tool calls per user message in this mode; then only ask_user is offered */
  readonly callBudget?: number | undefined
}

/**
 * A policy's answer. Precedence: deny > approve > allow. `undefined` = no opinion. ACT runs
 * without a human only if some policy allows; APPROVE always asks.
 */
export type Decision =
  | { deny: string; approve?: never; allow?: never }
  | { approve: string; deny?: never; allow?: never }
  | { allow: string; deny?: never; approve?: never }
  | undefined
  | null
  | void

export interface PolicyInput {
  session: string
  call: ToolCall
  spec: ToolInfo
  /** kernel-stamped: the dispatching plugin, or a name it may act as */
  actor: string
  /** a plugin's effective settings as the plugin reports them (it controls them: never loosen on these) */
  settingsOf(owner: string): Record<string, unknown> | undefined
  /** what the operator configured for a plugin (`plugins.config.<id>`): may loosen a check */
  configOf(owner: string): Record<string, unknown> | undefined
}

export interface Policy {
  id: string
  check(input: PolicyInput): Decision | Promise<Decision>
}

/** What the approver answered (UI, console grant, or system timeout/cancel). */
export interface ApprovalDecision {
  granted: boolean
  by?: 'user' | 'system' | PluginId
  reason?: string
  args?: Record<string, unknown>
}

// ---------------------------------------------------------------- capabilities

/** `plugin.json` → `capabilities` (the subset the kernel gates on). */
export interface Capabilities {
  sessions?: Array<'read' | 'create' | 'fork' | 'list' | 'all'>
  events?: { subscribe?: string[]; append?: string[]; emit?: string[]; actor?: string[] }
  tools?: { register?: boolean | string[]; dispatch?: string[] }
  approvals?: { grant?: string[] }
  services?: { provide?: string[]; use?: string[] }
  inspect?: Array<'tools' | 'context' | 'ephemeral'>
  http?: { routes?: boolean; mountRoot?: boolean }
  policy?: boolean
  context?: boolean
  blobs?: boolean
  llm?: boolean
  assets?: boolean
  contribute?: string[]
  secrets?: string[]
  exec?: boolean
  net?: string[]
  [k: string]: unknown
}

export type Runtime = 'inproc' | 'process' | `host:${string}`

export interface Manifest {
  id: PluginId
  version: string
  runtime?: 'node' | 'python' | string
  entry?: string
  mode?: Runtime
  dir?: string
  capabilities?: Capabilities
  requires?: Record<string, string>
  optional?: Record<string, string>
  provides?: Record<
    string,
    { version: string; methods?: Record<string, { session?: number; private?: boolean }> }
  >
  /**
   * Who may run it (docs/MANAGED_MODE.md): "user" plugins may run in a user's managed kernel behind
   * the gateway; "operator" ones (host folders, messaging, the operator's own tools) only in the
   * operator's kernel. Unset counts as "operator" in a managed kernel.
   */
  tenancy?: 'user' | 'operator'
  [k: string]: unknown
}

/** Result of a capability check. */
export type Gate = { ok: true } | { ok: false; reason: string }

// ---------------------------------------------------------------- the plugin API (`k`)

/**
 * The plugin's logger (`k.logger`): call it for info, or use the level methods. Arguments after the
 * message are key=value fields (a plain object) or an error, which is described in full.
 */
export interface Logger {
  (msg: string, ...a: unknown[]): void
  debug(msg: string, ...a: unknown[]): void
  info(msg: string, ...a: unknown[]): void
  warn(msg: string, ...a: unknown[]): void
  error(msg: string, ...a: unknown[]): void
}

export type Awaitable<T> = T | Promise<T>

/* eslint-disable @typescript-eslint/no-explicit-any -- payloads, config and request bodies are
   untrusted data the plugin checks itself */

/** An event as a plugin reads it (session ids arrive as plain strings from routes and events). */
export type PluginEvent<P = any> = Omit<LogEvent<P>, 'session' | 'actor' | 'origin'> & {
  readonly session: string
  readonly actor: string
  readonly origin?: string
}

/** A session as `k.log.list()` gives it to a plugin. */
export interface PluginSessionSummary {
  id: string
  title: string
  created: number
  updated: number
  lastSeq: number
  /** set when the session is a fork: where it branched off */
  fork: { parent: string; at: number } | null
  /** listed apart from chats (notifications, trainer events) */
  feed?: boolean
  archived?: boolean
}

/** The raw blob store (`k.log.blobs`, capability "blobs"; in process only). */
export interface BlobStore {
  put(data: Buffer | string): string
  has(sha: string): boolean
  get(sha: string): Buffer
  getText(sha: string): string
  putDataUrl(url: string): { blob: string; mime: string }
  getDataUrl(ref: { blob: string; mime: string }): string
}

/** A session object as `k.log.open` returns it (in process only). */
export interface SessionHandle {
  readonly id: string
  /** the newest `meta` title, else the header's, else "New chat" */
  readonly title: string
  readonly header?: { actor?: string; title?: string; meta?: Record<string, any> } | null
  readonly feed?: boolean
  read(opts?: { since?: number; kinds?: string[] }): PluginEvent[]
  readAll(until?: number): PluginEvent[]
  latest(kind: string): PluginEvent | null
}

/** A context block: text added to a session's system prompt. */
export interface ContextBlock {
  id: string
  system(session: string): Awaitable<string | null | undefined>
  order?: number
  requiresTools?: boolean
  /** shown only while this toolset (`<id>` of the plugin's own toolsets) is offered */
  toolset?: string
  /** a playbook (a procedure): shown only while a mode names it (`<plugin>.<playbook>`) */
  playbook?: string
}

/** Tool spec as plugins register it (the run context's session is a plain string). */
export interface PluginToolSpec extends Omit<ToolSpec, 'run' | 'tier'> {
  tier?: Tier | undefined
  run(args: any, ctx: ToolContext): Awaitable<ToolResult | string | null | undefined>
  [k: string]: unknown
}

/**
 * The API object a plugin's `setup(k)` receives (`Kernel.api()`), typed as it is in process.
 * Through the plugin host or the Python SDK every method returns a promise instead: plugin code
 * that may run there `await`s each call (awaiting a plain value is harmless in process).
 *
 * `C` is the plugin's config (`plugins.config.<id>` merged with its settings defaults): check it
 * once in `setup`, then trust the type.
 */
export interface PluginApi<C = Record<string, unknown>> {
  readonly id: string
  readonly kernelVersion: string
  /** the kernel runs managed (multi-user gateway): settings the operator owns stay out of reach */
  readonly managed: boolean
  readonly config: C
  readonly root: string
  readonly home: string
  /**
   * the config file (holds API keys; null when the kernel runs without one). With `home`, what
   * `refusedFolder` (sdk/roots.ts) keeps away from anything a plugin hands to a sandbox.
   */
  readonly configPath: string | null
  /** private data directory (created on first use, mode 0700) */
  readonly dataDir: string
  /** an environment variable; only names in `capabilities.secrets` (when declared) */
  env(name: string): string
  log: {
    append(session: string, kind: string, payload?: object, opts?: { actor?: string }): PluginEvent
    read(session: string, opts?: { since?: number; kinds?: string[] }): PluginEvent[]
    readAll(session: string): PluginEvent[]
    latest(session: string, kind: string): PluginEvent | null
    create(opts?: { title?: string; meta?: object }): { id: string }
    open(id: string): SessionHandle | null
    list(): PluginSessionSummary[]
    fork(id: string, at?: number, opts?: { title?: string }): { id: string }
    readonly blobs: BlobStore
  }
  events: {
    /** subscribe to persisted events of a kind (or "*"); returns an unsubscribe function */
    on(kind: string, fn: (e: PluginEvent) => unknown): () => void
    /** ephemeral event (not persisted): live deltas, progress, run state */
    emit(session: string, type: string, data?: unknown): void
    /** accept `<plugin id>.*` events posted by a UI; `validate` may throw to reject (400) */
    acceptUser(kind: string, opts?: { validate?: (payload: any) => unknown }): void
    onEphemeral(fn: (e: { session: string; type: string; data?: unknown }) => void): () => void
  }
  tools: {
    register(spec: PluginToolSpec): void
    list(): ToolInfo[]
    /** the toolsets running plugins declare in their manifests */
    toolsets(): ToolsetInfo[]
    /** the `modes` suggested in the manifests of running plugins (unvalidated: use cleanModes) */
    modeSuggestions(): Array<{ id: string; modes: unknown }>
    dispatch(
      session: string,
      call: {
        id: string
        name: string
        args?: Record<string, unknown> | null | undefined
        /** the model's arguments were not JSON: the call fails with this (logged) */
        argsError?: string | undefined
        argsRaw?: string | undefined
        /** refuse the call with this reason (logged as its result) */
        unavailable?: string | undefined
      },
      opts?: { signal?: AbortSignal; meta?: object; actor?: string },
    ): Promise<DispatchResult>
  }
  approvals: {
    /** "Always allow" `tool` in a session this plugin created (kernel writes the event). */
    grant(session: string, g: { tool: string; reason?: string }): PluginEvent | null
  }
  policy: { add(p: Policy): void }
  context: {
    add(c: ContextBlock): void
    collect(
      session: string,
      opts?: { tools?: boolean },
    ): Awaitable<
      Array<{
        id: string
        plugin: string
        text: string | null | undefined
        toolset?: string | undefined
        playbook?: string | undefined
      }>
    >
    list(): Array<{
      id: string
      plugin: string
      order: number
      requiresTools: boolean
      toolset?: string | undefined
      playbook?: string | undefined
    }>
  }
  services: {
    /** publish a service (one provider per name) */
    provide<N extends ServiceName>(name: N, impl: Services[N]): void
    /** a service, or throw when it is not available */
    get<N extends ServiceName>(name: N): Services[N]
    has(name: ServiceName): boolean
    /** a service, or null when it is not available */
    optional<N extends ServiceName>(name: N): Services[N] | null
  }
  http: {
    /** route mounted at /api/<plugin id><path>; auth 'token' (default) | 'query' | 'none' */
    route<P extends string>(
      method: string,
      path: P,
      handler: HttpHandler<P>,
      opts?: 'token' | 'query' | 'none' | { auth?: 'token' | 'query' | 'none' },
    ): void
    mountRoot(
      handler: (req: IncomingMessage, res: ServerResponse, next: () => void) => unknown,
    ): void
  }
  /** expose a folder of the plugin's browser modules at /api/assets/<id>/… */
  assets(relDir: string): void
  /** extension-point contribution (e.g. 'ui.renderer'), listed by GET /contributions */
  contribute(point: string, data: Record<string, unknown>): void
  lifecycle: {
    on(name: string, fn: (...args: any[]) => unknown): void
  }
  onStop(fn: () => Awaitable<void>): void
  settings: {
    /** the config the plugin actually runs with (shown by the config editor) */
    effective(fn: (() => object) | object): void
    /** apply a saved config without a restart (fields with apply 'live' | 'sandbox') */
    onChange(fn: (cfg: C) => Awaitable<unknown>): void
  }
  logger: Logger
}

/** Names of the `:param` segments of a route path: '/sessions/:id/files/:name' -> 'id' | 'name'. */
export type RouteParamNames<P extends string> = P extends `${string}:${infer Name}/${infer Rest}`
  ? Name | RouteParamNames<`/${Rest}`>
  : P extends `${string}:${infer Name}`
    ? Name
    : never

/** The parameters of a route, by name (each present when the route matched). */
export type RouteParams<P extends string> = string extends P
  ? Record<string, string>
  : { readonly [K in RouteParamNames<P>]: string } & Record<string, string>

export type HttpHandler<P extends string = string> = (
  req: IncomingMessage,
  res: ServerResponse,
  ctx: { params: RouteParams<P>; query: URLSearchParams; json(): Promise<any> },
) => Awaitable<unknown> // the return value is ignored (`return res.end(…)` is common)

export interface Plugin<C = Record<string, unknown>> {
  setup(k: PluginApi<C>): Awaitable<unknown>
}
