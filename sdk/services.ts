/**
 * Service contracts: one interface per service name a plugin can `provide` / `get`.
 *
 * Type-only module (erased at run time). `PluginApi.services` is keyed by `Services`, so a
 * provider whose methods drift from its contract no longer compiles, and a consumer gets the
 * provider's types without importing the provider.
 *
 * Sessions are plain strings here: the kernel checks a caller's reach before a call reaches the
 * provider (out of process: `serviceMethods` + session binding, PLUGIN_CONTRACT.md).
 *
 * Methods a provider implements synchronously return `Awaitable<T>`: through a plugin host or
 * the Python SDK every call is a promise, so consumers `await` them (works in process too).
 *
 * Example:
 *   const sandbox = k.services.get('sandbox')            // SandboxService
 *   const r = await sandbox.exec({ session, argv: ['ls'] })
 */
import type { Readable, Writable } from 'node:stream'
import type { Awaitable, ToolInfo } from './types.ts'

// ---------------------------------------------------------------- sandbox (docs/SANDBOX_CONTRACT.md)

export interface SandboxCapabilities {
  backend: string
  workdir: string
  network: 'none' | 'egress'
  persistentFiles: boolean
  /** where read-only data folders appear, when the backend supports them */
  mounts?: string
  console?: 'pty' | 'exec'
}

export interface Health {
  ok: boolean
  backend?: string
  problems: string[]
  warnings?: string[]
  version?: string
}

export interface FileInfo {
  path: string
  size: number
  mime: string
}

export interface ExecOptions {
  session: string
  argv: string[]
  stdin?: string | Buffer | undefined
  env?: Record<string, string> | undefined
  /** working folder relative to the workdir */
  cwd?: string | undefined
  timeoutMs?: number | undefined
  onOutput?: ((chunk: { stream: string; text: string }) => void) | undefined
  signal?: AbortSignal | undefined
}

export interface ExecResult {
  stdout: string
  stderr: string
  exitCode: number | null
  timedOut: boolean
  aborted: boolean
  truncated: boolean
  durationMs: number
  files: FileInfo[]
  containerStarted?: boolean
}

export interface SpawnOptions {
  env?: Record<string, string> | undefined
  cwd?: string | undefined
}

/** A long-lived process with pipes (`spawn`). */
export interface SandboxProc {
  stdin: Writable
  stdout: Readable
  stderr: Readable
  kill(): void
  exited: Promise<number | null>
}

export interface PtyOptions {
  argv?: string[]
  cols?: number
  rows?: number
  env?: Record<string, string>
  cwd?: string
}

/** An interactive terminal (`pty`, only with `console: 'pty'`). */
export interface SandboxTerm {
  id?: string
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(fn: (text: string) => void): void
  onExit(fn: (code: number | null) => void): void
}

export interface SandboxService {
  capabilities(): Awaitable<SandboxCapabilities>
  health(): Promise<Health>
  exec(o: ExecOptions): Promise<ExecResult>
  writeFile(session: string, relPath: string, data: string | Buffer): Promise<void>
  /** throws `{status: 400|403|404|413}`; refuses paths outside the workdir */
  readFile(session: string, relPath: string): Promise<{ data: Buffer; size: number; mime: string }>
  listFiles(session: string, dir?: string): Promise<FileInfo[]>
  /** stop processes, keep files */
  reset(session: string): Promise<void>
  /** stop processes, delete files */
  destroy(session: string): Promise<void>
  /** copy a session's files (on session fork) */
  fork(from: string, to: string): Promise<void>
  release?(session: string): Promise<void>
  /** kill every running container, keep files; returns how many */
  restartAll?(): Promise<number>
  spawn?(session: string, argv: string[], opts?: SpawnOptions): Promise<SandboxProc>
  pty?(session: string, o: PtyOptions): Promise<SandboxTerm>
  /** in-process only (not in `serviceMethods`): the host folder of a bind workspace, if any */
  hostDir?(session: string): string | null
  /** what it is doing now (open terminals, running commands); see AgentService.busy */
  busy?(): Awaitable<string[]>
}

// ---------------------------------------------------------------- egress

export interface EgressProxy {
  host: string
  addr: string | null
  port: number
  env: Record<string, string>
  /** the proxy listens on a host loopback address (a slirp4netns backend reaches it at 10.0.2.2) */
  loopback?: boolean
  /** addr was set by the operator (the backend keeps it) */
  pinned?: boolean
}

export interface EgressService {
  list(): Awaitable<string[]>
  /** add a domain (normalized: lower-case host or `*.host`; the proxy reloads); returns the entry */
  add(domain: string): Awaitable<string>
  isAllowed(host: string): Awaitable<boolean>
  health(): Awaitable<Health>
  /**
   * start the proxy if needed and describe it for a sandbox backend. With a `session` (and the
   * workspace plugin on) the proxy variables carry that chat's credential, so the proxy can add
   * the chat's workspace domains to the allowlist for its connections.
   */
  proxy(session?: string): Promise<EgressProxy>
}

// ---------------------------------------------------------------- llm

/** OpenAI-style chat message (assistant messages may carry Claude's `thinking_blocks`). */
export interface LlmMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content?: unknown
  tool_call_id?: string
  tool_calls?: unknown[]
  thinking_blocks?: unknown[]
  [k: string]: unknown
}

export interface LlmStreamArgs {
  provider: string
  model?: string | undefined
  effort?: string | undefined
  temperature?: number | undefined
  messages: LlmMessage[]
  tools?:
    | Array<{
        type: 'function'
        function: { name: string; description?: string; parameters?: unknown }
      }>
    | undefined
  signal?: AbortSignal | undefined
  [k: string]: unknown
}

/** Text deltas `{content, reasoning}`, then one final item with `toolCalls`. */
export interface LlmDelta {
  content?: string | undefined
  reasoning?: string | undefined
  toolCalls?: Array<{ id: string; name: string; arguments: string }> | undefined
  thinkingBlocks?: unknown[] | undefined
  usage?: Record<string, unknown> | undefined
  timings?: Record<string, unknown> | undefined
  contextWindow?: number | null | undefined
  [k: string]: unknown
}

export interface ProviderStatus {
  ok: boolean
  missing: string[]
  endpoint: string
  model: string
  models: string[]
}

export interface LlmService {
  stream(args: LlmStreamArgs): AsyncIterable<LlmDelta>
  status(): Awaitable<Record<string, ProviderStatus>>
}

// ---------------------------------------------------------------- notify

export type NotifyLevel = 'info' | 'warn' | 'critical'

export interface Notification {
  level?: NotifyLevel | undefined
  title: string
  text?: string | undefined
  session?: string | undefined
  data?: object | undefined
  /** who sends it, shown on the card ("train-ops", "scheduler", …) */
  source?: string | undefined
}

export interface NotifyPayload {
  level: NotifyLevel
  title: string
  text: string
  data?: object
  session?: string
  source?: string
}

export type NotifyAnswer = string | string[] | Record<string, string | string[]>

export interface NotifyService {
  send(n: Notification): Awaitable<NotifyPayload>
  /** answer a waiting `ask_user` question from a channel; false when none waits */
  answer(qid: string, answer: NotifyAnswer, by?: string): Awaitable<boolean>
  /** register a delivery channel (in process: a function cannot cross the plugin pipe) */
  addSender(fn: (payload: NotifyPayload) => unknown): void
  /** id of the notifications session */
  session(): Awaitable<string>
}

// ---------------------------------------------------------------- guard: budget, approval modes

export interface BudgetResource {
  used: number
  cap: number | null
  over: boolean
}

export interface BudgetStatus {
  day: string
  resources: Record<string, BudgetResource>
}

export interface BudgetService {
  /** record usage of a resource; returns the amount counted */
  record(resource: string, amount: number, ms?: number): Awaitable<number>
  status(): Awaitable<BudgetStatus>
  over(resource: string): Awaitable<boolean>
}

export interface ApprovalModesService {
  /** whether guard decides approvals for this tool (the approvals plugin then abstains) */
  covers(
    spec: ToolInfo,
    settingsOf?: (owner: string) => Record<string, unknown> | undefined,
    configOf?: (owner: string) => Record<string, unknown> | undefined,
  ): boolean
}

// ---------------------------------------------------------------- agent

/** Run settings (provider, model, effort, temperature, tools, systemPrompt, …). */
export type AgentSettings = Record<string, unknown>

export interface InjectPayload {
  source: string
  event?: string
  run_id?: string
  text?: string
  data?: unknown
  /**
   * Run the woken turn with the tools mode lowered to at most this ('off' < 'ask' < 'auto'); the
   * chat's own mode (or the settings given with the inject) wins when it is lower. It can never
   * raise a mode. Logged with the event, so a replay sees the same cap.
   */
  maxTools?: 'off' | 'ask'
  [k: string]: unknown
}

export interface AgentService {
  running(session: string): Awaitable<boolean>
  /** start a run; throws with status 409 when one is active */
  wake(session: string, settings: AgentSettings): Awaitable<{ done: Promise<void> }>
  inject(
    session: string,
    payload: InjectPayload,
    settings?: AgentSettings,
  ): Awaitable<{ queued: boolean; position: number; duplicate?: boolean }>
  settings(session: string, patch?: AgentSettings): Awaitable<AgentSettings>
  queued(session: string): Awaitable<number>
  stop(session: string): Awaitable<unknown>
  /**
   * Hide what the agent did in `(from, upto]` from the model, with `note` in its place (the log
   * keeps everything; EVENTS.md `agent-loop.rewind`). Refused (`{ok: false, reason}`) when a summary
   * already covers part of the range or `from` is inside a tool call; throws 409 while a run is active.
   */
  rewind(
    session: string,
    r: { from: number; upto: number; note: string; by?: string },
  ): Awaitable<{ ok: true; seq: number } | { ok: false; reason: string }>
  /**
   * What it is doing now, one line each (turns running). Any service may have it: a managed
   * kernel's `GET /managed/busy` collects them, and the gateway does not stop the kernel while
   * one is non-empty. Through a plugin host, list it in `serviceMethods` only when implemented.
   */
  busy?(): Awaitable<string[]>
  /**
   * The service as one caller sees it; the kernel calls it with the caller's identity (K-7) and
   * hands the result to that caller. Callers outside the kernel process get no `rewind`.
   */
  forCaller?(caller: { plugin: string; inproc: boolean }): Partial<AgentService>
}

// ---------------------------------------------------------------- scheduler

export interface SchedulerAction {
  describe?: string
  run(args: Record<string, unknown>, ctx: { session: string; job: unknown; run: unknown }): unknown
}

export interface SchedulerService {
  /** register an action jobs can run ("plugin.thing"); returns an unregister function */
  action(name: string, a: SchedulerAction): () => void
  actions(): Awaitable<Array<{ name: string; describe: string }>>
  create(req: Record<string, unknown>): Promise<{ job: unknown; warnings: string[] }>
  list(session?: string): Awaitable<unknown[]>
  cancel(id: string): Awaitable<void>
  /** jobs running now; see AgentService.busy */
  busy?(): Awaitable<string[]>
}

// ---------------------------------------------------------------- slots (docs/MANAGED_MODE.md)

/** A slot held by a holder (a session id for sandboxes). */
export interface SlotLease {
  lease: string
  kind: string
  holder: string
  label?: string
  since: number
}

/**
 * Limits on concurrent things of a kind ('sandbox'): per user (this kernel) and, behind the
 * multi-user gateway, for the whole machine. A holder that already holds a slot of the kind gets
 * the same lease back (its label updated), so acquiring again is safe.
 */
export interface SlotsService {
  /** Take a slot of `kind` for `holder`; when none is free, `busy` names who holds them. */
  acquire(
    kind: string,
    holder: string,
    opts?: { label?: string | undefined },
  ): Awaitable<
    | { ok: true; lease: string }
    | {
        ok: false
        busy: Array<{ holder: string; label?: string }>
        limit: number
        scope: 'user' | 'machine'
      }
  >
  /** Give a slot back (an unknown lease is ignored). */
  release(lease: string): Awaitable<void>
  /** Slots held now, of one kind or all. */
  list(kind?: string): Awaitable<SlotLease[]>
}

// ---------------------------------------------------------------- workspace

/** What a plugin registers with the workspace service: one section of every workspace. */
export interface WorkspaceSection {
  /** the plugin's own version (checked against the workspace plugin's supported ranges) */
  version: string
  /** check a stored or posted section; returns the normalised value, throws with the reason */
  normalize(value: unknown): unknown
  /** the section that would recreate this chat's current setup, or null when it has none */
  snapshot?(session: string): unknown
  /** short label for the editor */
  label?: string
}

/** A chat's workspace section: the value, and the seq of the `workspace.select` that chose it. */
export interface WorkspaceResolved<T = unknown> {
  id: string
  since: number
  value: T
}

/**
 * Workspace plugin: named bundles of per-plugin settings that chats pick. Plugins register a
 * section and read their layer with `resolve`; see sdk/workspace.ts for the precedence rule.
 * In process only (no `serviceMethods`): plugins outside the kernel cannot read other chats.
 */
export interface WorkspaceService {
  /** register a plugin's section; `ok: false` says why it is not used (version, unknown plugin) */
  register(plugin: string, section: WorkspaceSection): { ok: boolean; reason?: string }
  /** the section of the chat's workspace for `plugin`, or null (none selected, deleted, no section) */
  resolve<T = unknown>(session: string, plugin: string): WorkspaceResolved<T> | null
  /** called after a workspace was saved or deleted: `(workspaceId)` */
  onChange(fn: (id: string) => void): () => void
  /**
   * Change the calling plugin's own section of the chat's workspace (saved for every chat that uses
   * it). `change` gets the current section (or null) and returns the new one, which the plugin's
   * `normalize` checks. Returns null, changing nothing, when the chat has no workspace. Only the
   * caller's own section can be changed (the kernel tells the service who is calling).
   */
  amend<T = unknown>(session: string, change: (current: T | null) => T): { id: string } | null
}

// ---------------------------------------------------------------- the registry

export interface Services {
  sandbox: SandboxService // sandbox-podman (tests: sandbox-fake)
  egress: EgressService // sandbox-egress
  llm: LlmService // llm
  notify: NotifyService // notify
  budget: BudgetService // guard
  'approval-modes': ApprovalModesService // guard
  agent: AgentService // agent-loop
  scheduler: SchedulerService // scheduler
  slots: SlotsService // slots
  workspace: WorkspaceService // workspace
}

export type ServiceName = keyof Services
