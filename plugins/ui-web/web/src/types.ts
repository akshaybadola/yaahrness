/**
 * Types shared by ui-web's React app: the folded messages the chat renders (events.ts), the live
 * stream state (session.ts), chat settings, loaded UI contributions (extensions.ts) and the slash
 * command table (commands.ts, builtins.ts). Type-only: nothing here exists at run time.
 *
 * What plugin modules see (`ctx.api`, the ctx of each extension point) is in sdk/ui.ts, shared
 * with the plugins' own `ui/` modules.
 *
 * Example:
 *   import type { Msg, ToolMsg } from './types.ts'
 *   const tools = messages.filter((m): m is ToolMsg => m.role === 'tool')
 */
import type {
  CommandCtx,
  CommandUi,
  Completion,
  MountFn,
  UiApi,
  UiEvent,
} from '../../../../sdk/ui.ts'

export type { CommandCtx, CommandUi, Completion, UiApi, UiEvent }

/* eslint-disable @typescript-eslint/no-explicit-any -- tool arguments, plugin payloads and module
   exports are whatever another plugin wrote */

/** A value or a promise of it. */
export type Awaitable<T> = T | Promise<T>

/** An image stored by the kernel (`/api/blobs/<sha>`). */
export interface BlobRef {
  blob: string
  mime: string
}

/** An image of a message: a data URL, or a stored blob. */
export type ImageRef = string | BlobRef

/** A file a tool wrote (`data.files` of a tool result; other tools may write anything there). */
export interface ToolFile {
  path: string
  mime?: string
  size: number
}

export interface UserMsg {
  id: string
  seq: number
  role: 'user'
  ts: number
  content: string
  /** displayable URLs */
  images?: string[]
  /** what was logged (resent on edit) */
  imageRefs?: ImageRef[]
  steer?: true
}

export interface AssistantMsg {
  id: string
  /** missing on the streamed draft */
  seq?: number
  role: 'assistant'
  ts?: number
  content: string
  stream?: string
  reasoning?: string
  reasoningTokens?: number
  toolCalls?: unknown[]
  error?: string
  draft?: true
}

export type ToolStatus =
  'pending' | 'running' | 'done' | 'error' | 'denied' | 'cancelled' | 'interrupted'

export interface ToolMsg {
  id: string
  seq: number
  session?: string | undefined
  role: 'tool'
  toolCallId: string
  name: string
  tier?: string
  args: Record<string, any> | null
  argError: string
  status: ToolStatus
  content: string
  stdout: string
  stderr: string
  approvalReason?: string
  /** plugin that registered the tool */
  owner?: string
  edited?: boolean
  isError?: boolean
  exitCode?: number | null
  durationMs?: number | null
  files?: ToolFile[]
  /** plugin events about this call (tool card modules get them) */
  related?: UiEvent[]
}

export interface BannerMsg {
  id: string
  seq: number
  role: 'banner'
  content: string
}

/** An event a plugin's `ui.renderer` draws. */
export interface PluginMsg {
  id: string
  seq: number
  role: 'plugin'
  kind: string
  event: UiEvent
  /** set when the renderer groups events (`foldKey`) */
  related?: UiEvent[]
}

/**
 * A compaction: the event `agent-loop.compaction` (why it ran, what it kept, what it cost), or a
 * `summary` event written before that event existed (then `compaction` is null).
 */
export interface SummaryMsg {
  id: string
  /** seq of the compaction event, or of the summary event */
  seq: number
  role: 'summary'
  ts: number
  compaction: Record<string, any> | null
  /** the summary event's payload when there is no compaction event */
  summary?: Record<string, any>
}

/** One entry of the chat as fold() builds it. */
export type Msg = UserMsg | AssistantMsg | ToolMsg | BannerMsg | PluginMsg | SummaryMsg

/** The model call waits before another attempt (ephemeral `retry`). */
export interface RetryInfo {
  status?: number
  code?: string
  until: number
  retry: number
  of: number
  hinted?: boolean
  waitMs?: number
}

/** The reply being streamed. */
export interface Draft {
  /** the stream id of the reply (llm); undefined if a provider sends none */
  stream: string | undefined
  content: string
  reasoning: string
}

/** Ephemeral state of the open chat (not in the log). */
export interface LiveState {
  progress: Record<string, { stdout: string; stderr: string }>
  draft: Draft | null
  retry?: RetryInfo | null | undefined
}

/** A provider id: azure, openai, gemini, anthropic or a named instance of the llm plugin. */
export type Provider = string
export type ToolsMode = 'off' | 'ask' | 'auto'

/** Browser settings: a model per provider. */
export interface Settings {
  provider: Provider
  models: Record<Provider, string>
  /** '' = the model's default */
  effort: string
  tools: ToolsMode
  systemPrompt: string
  /** '' = omit */
  temperature: string
}

/** The per-session form (`agent-loop.settings`, sent with each message). */
export interface FlatSettings {
  provider: Provider
  model: string
  effort: string
  temperature: string
  tools: ToolsMode
  systemPrompt: string
}

/** What a contributed browser module may export (each point uses some of it). */
export interface UiModule {
  mount?: MountFn<any>
  /** renderers: events with the same key form one block */
  foldKey?(e: UiEvent): unknown
  /** toolbar buttons and commands */
  run?(ctx: any): unknown
  complete?(ctx: CommandCtx): Awaitable<Completion[] | unknown>
}

/** One contribution as GET /contributions lists it. */
export interface Contribution {
  plugin: string
  point: string
  data: Record<string, any>
}

export interface RendererEntry {
  mod: UiModule
  plugin: string
  merge: boolean
}

export interface PanelEntry {
  id: string
  title?: string
  icon?: string
  order?: number
  mod: UiModule
  plugin: string
}

export interface ToolbarEntry {
  id?: string
  title?: string
  label?: string
  icon?: string
  panel?: string
  mod: UiModule | null
  plugin: string
}

export interface LinkEntry {
  title: string
  href: string
  plugin: string
}

/** `ui.command` data (validated by buildRegistry). */
export interface CommandData {
  name?: string
  aliases?: string[]
  args?: string | undefined
  help?: string | undefined
  usage?: string | undefined
  requiresArgs?: boolean
}

export interface CommandContribution {
  plugin: string
  data: CommandData
  mod: UiModule
}

/** Every loaded UI contribution, by point. */
export interface Extensions {
  renderers: Record<string, RendererEntry>
  /** kind -> the renderer module whose blocks it attaches to */
  attach: Record<string, UiModule>
  panels: Record<string, PanelEntry>
  toolcards: Record<string, { mod: UiModule; plugin: string }[]>
  toolbar: ToolbarEntry[]
  links: LinkEntry[]
  commands: CommandContribution[]
}

/** The extension context: contributions plus the host API factory. */
export interface ExtValue extends Extensions {
  makeApi(session: string | null, panel?: string): UiApi
}

/** Token and timing figures for the stats line (events.ts usageStats). */
export interface LastUsage {
  in: number
  out: number
  cached: number
  cacheWrite: number
  ttftMs?: number
  totalMs?: number
  tps: number | null
  ctx: number
  window: number | null
}

export interface UsageStats {
  last: LastUsage | null
  totalIn: number
  totalOut: number
  totalCached: number
  replies: number
  cost: number
  unpriced: number
}

/** `[value, label]` of the reasoning-effort picker. */
export type EffortOption = readonly [string, string]

/**
 * The app-side actions a built-in command gets as `ui` (App.tsx builds it every render). Plugin
 * commands see it as `CommandUi`.
 */
export interface AppUi extends CommandUi {
  events(): UiEvent[]
  stats(): UsageStats
  settings(): Settings & { model: string }
  models(): string[]
  effortOptions: readonly EffortOption[]
  setModel(m: string): void
  setEffort(e: string): void
  setTools(t: ToolsMode): void
  newChat(): unknown
  fork(title?: string): Promise<void>
  archive(): unknown
  rename(title: string): unknown
  exportChat(kind: 'json' | 'md'): unknown
  retry(): unknown
  regenerate(): unknown
  stop(): unknown
  pickFiles(): void
  commands(): CommandTable
}

/** What a command's `run` and `complete` get. */
export interface RunCtx {
  argv: string[]
  rest: string
  api: UiApi
  ui: AppUi
}

/** A built-in command (builtins.ts). */
export interface Builtin {
  name: string
  aliases?: string[]
  args?: string | undefined
  help?: string | undefined
  /** examples, shown by `/help <cmd>` */
  usage?: string | undefined
  /** no arguments: show the help instead of running */
  requiresArgs?: boolean
  run(ctx: RunCtx): unknown
  complete?(ctx: RunCtx): Awaitable<Completion[]>
}

/** A row of the command table: a built-in or a plugin's `ui.command`. */
export interface Command extends Omit<Builtin, 'complete'> {
  /** null for built-ins */
  plugin: string | null
  /** the name /help lists (`plugin:name` when a built-in has the short one) */
  primary: string
  complete?: ((ctx: RunCtx) => Awaitable<unknown>) | undefined
}

/** Every name a command answers to -> the command. */
export type CommandTable = Record<string, Command>
