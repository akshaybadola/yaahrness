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
 */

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
  provides?: Record<string, { version: string; methods?: Record<string, { session?: number; private?: boolean }> }>
  [k: string]: unknown
}

/** Result of a capability check. */
export type Gate = { ok: true } | { ok: false; reason: string }

// ---------------------------------------------------------------- the plugin API (`k`)

export interface Logger {
  (msg: string): void
  debug(msg: string, fields?: Record<string, unknown>): void
  info(msg: string, fields?: Record<string, unknown>): void
  warn(msg: string, fields?: Record<string, unknown>): void
  error(msg: string, fields?: Record<string, unknown>): void
}

export type Awaitable<T> = T | Promise<T>

/**
 * The API object a plugin's `setup(k)` receives. In process the methods are synchronous; through
 * the plugin host / Python SDK they return promises, so plugin code `await`s them (works for both).
 */
export interface PluginApi {
  readonly id: PluginId
  readonly kernelVersion: string
  readonly config: Record<string, unknown>
  readonly root: string
  readonly home: string
  readonly dataDir: string
  env(name: string): string
  log: {
    append(session: SessionId, kind: string, payload?: object, opts?: { actor?: string; parent?: number }): Awaitable<LogEvent>
    read(session: SessionId, opts?: { kinds?: string[]; after?: number; limit?: number }): Awaitable<LogEvent[]>
    readAll(session: SessionId): Awaitable<LogEvent[]>
    latest(session: SessionId, kind: string): Awaitable<LogEvent | null>
    create(opts?: { title?: string; meta?: object }): Awaitable<{ id: SessionId }>
    list(): Awaitable<SessionSummary[]>
    fork(id: SessionId, at?: number, opts?: object): Awaitable<{ id: SessionId }>
  }
  events: {
    on(kind: string, fn: (e: LogEvent) => void): void
    emit(session: SessionId, type: string, data?: unknown): void
  }
  tools: {
    register(spec: ToolSpec): void
    list(): Awaitable<Array<Omit<ToolInfo, 'private'>>>
    dispatch(
      session: SessionId,
      call: { id: string; name: string; args?: Record<string, unknown> },
      opts?: { signal?: AbortSignal; meta?: object; actor?: string },
    ): Promise<ToolResult>
  }
  approvals: {
    /** "Always allow" `tool` in a session this plugin created (kernel writes the event). */
    grant(session: SessionId, g: { tool: string; reason?: string }): Awaitable<LogEvent<ApprovalPayload> | null>
  }
  policy: { add(p: Policy): void }
  services: {
    provide(name: string, impl: object): void
    get<T = unknown>(name: string): { impl: T; version: string } | undefined
    has(name: string): Awaitable<boolean>
    optional<T = unknown>(name: string): { impl: T; version: string } | undefined
  }
  http: {
    route(method: string, path: string, handler: HttpHandler, opts?: { auth?: 'token' | 'none' }): Awaitable<void>
  }
  settings: {
    effective(fn: () => Record<string, unknown>): void
    onChange(fn: (cfg: Record<string, unknown>) => void): void
  }
  onStop(fn: () => Awaitable<void>): void
  logger: Logger
}

export type HttpHandler = (
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  ctx: { params: Record<string, string>; query: URLSearchParams; json(): Promise<unknown> },
) => Awaitable<void>

export interface Plugin {
  setup(k: PluginApi): Awaitable<void>
}
