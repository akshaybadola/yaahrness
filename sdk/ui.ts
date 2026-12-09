/**
 * Types for plugin browser modules (docs/UI_CONTRACT.md): the host API ui-web hands them as
 * `ctx.api`, the contexts of each extension point and the module shapes.
 *
 * Type-only, browser side: checked by tsconfig.ui.json (DOM lib, no Node types), so it imports
 * nothing from the server-side `types.ts`. A ui module imports it with
 * `import type { MountCtx, UiApi } from '../../../sdk/ui.ts'` (erased when the kernel strips the
 * module for the browser).
 *
 * Example:
 *   export const mount: MountFn<PanelCtx> = (host, { api }) => {
 *     host.textContent = api.session ?? 'no chat'
 *   }
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- event payloads and props are whatever the
   plugin wrote: modules check what they read */

/** A logged event as the browser gets it. */
export interface UiEvent<P = any> {
  seq: number
  ts: number
  session?: string
  kind: string
  payload: P
  actor?: string
  origin?: string
  parent?: number | null
}

/** The host API (`ctx.api`); one per mount, bound to the open chat. */
export interface UiApi {
  /** the open chat's id */
  readonly session: string | null
  /** append a user event of a kind some plugin accepts (validated server-side) */
  postEvent(kind: string, payload: unknown): Promise<unknown>
  /** fetch for kernel API routes (sign-in cookie + `x-harness-request: 1`) */
  fetch(path: string, init?: RequestInit): Promise<Response>
  /** the path unchanged, for <img>, <iframe>, pdf.js (the cookie authenticates it) */
  url(path: string): string
  /** listen to the global stream over the page's one shared connection; returns `off` */
  onGlobal(type: string, fn: (e: any) => void): () => void
  /** show (and update) a side-pane panel, expanding the pane */
  openPanel(id: string, props?: Record<string, unknown>): void
  /** collapse the pane if that panel (default: the caller) is the tab on screen */
  closePanel(id?: string): void
  /** panels only: remember JSON state for this chat (merged into props on the next mount) */
  savePanelState(state: Record<string, unknown>): void
  /** send a user message as if typed */
  sendMessage(
    text: string,
    opts?: { images?: string[]; meta?: unknown; interrupt?: boolean },
  ): Promise<unknown>
  openChat(sessionId: string): void
  openSettings(pluginId: string): void
  composer: {
    attach(o: { text?: string; images?: string[]; meta?: unknown }): void
    focus(): void
  }
  /** a CSS variable of the app theme, e.g. theme('muted') */
  theme(name: string): string
}

/** `ui.renderer` */
export interface RendererCtx<P = any> {
  event: UiEvent<P>
  related: UiEvent[]
  session: string | null
  api: UiApi
}

/** `ui.toolcard`: the call, and plugin events carrying its `call_id` */
export interface ToolCardCtx {
  call: {
    id: string
    name: string
    args?: Record<string, unknown>
    status?: string
    [k: string]: any
  }
  related: UiEvent[]
  session: string | null
  api: UiApi
}

/** `ui.panel` */
export interface PanelCtx<Props = Record<string, any>> {
  props: Props
  session: string | null
  api: UiApi
}

/** What `mount` returns; `update` gets the new ctx. */
export interface Mounted<Ctx> {
  update?(ctx: Ctx): void
  destroy?(): void
}

export type MountFn<Ctx> = (host: HTMLElement, ctx: Ctx) => Mounted<Ctx> | void

/** The part of the composer's command `ui` that plugin commands use. */
export interface CommandUi {
  notice(text: string): void
  show(markdown: string, o?: { title?: string }): void
  session(): string | null
  ensureSession(): Promise<string>
  running(): boolean
  pluginOff(id: string): boolean
  [k: string]: any
}

/** `ui.command`: `run(ctx)` and optionally `complete(ctx)` */
export interface CommandCtx {
  argv: string[]
  rest: string
  api: UiApi
  ui: CommandUi
}

export type Completion =
  | string
  | {
      value: string
      label?: string | undefined
      help?: string | undefined
      keepOpen?: boolean | undefined
    }
