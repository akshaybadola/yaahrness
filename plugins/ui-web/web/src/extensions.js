/**
 * UI extension points: loads what other plugins contribute and builds the host API their browser
 * modules get (docs/UI_CONTRACT.md).
 *
 * Points:
 *   ui.renderer {kind, module, also?}  draws events of `kind` in the chat; `also` lists kinds that
 *                                      attach to an existing block (module exports `foldKey`)
 *   ui.panel    {id, title, icon?, order?, module}  a tab in the side pane, shown unless its plugin
 *               is switched off in the chat (agent-loop.plugins); mounted
 *                                      the first time it is shown (props may be {})
 *   ui.toolcard {tools: [...], module}      drawn inside the tool cards of those tools
 *   ui.toolbar  {id, title, icon?, panel?}  a button above the composer; opens `panel` or calls
 *                                           the module's `run(ctx)`
 *   ui.link     {title, href}               a link in the sidebar
 *   ui.command  {name, aliases?, args?, help?, module}  a `/name` command in the composer; the
 *                                           module exports `run({argv, rest, api, ui})` and
 *                                           optionally `complete(...)` (commands.js)
 *
 * Every module exports `mount(host, ctx)` -> {update(ctx), destroy()} (toolbar modules: `run`).
 *
 * Example:
 *   const ext = await loadExtensions()
 *   ext.renderers['notify.question'].mod.mount(div, { event, related, session, api })
 */
import { createContext } from 'react'
import { contributions, onGlobal, postEvent, REQUEST_HEADERS } from './api.js'

/** The loaded contributions and the host API factory, shared with deep components. */
export const ExtContext = createContext({
  renderers: {},
  attach: {},
  panels: {},
  toolcards: {},
  toolbar: [],
  links: [],
  commands: [],
  /** Host API for a session (the real one is set by App). */
  makeApi: () => ({}),
})

/**
 * Import one plugin module.
 *
 * @param {{plugin: string, data: {module: string}}} c
 * @returns {Promise<object|null>}
 */
async function load(c) {
  try {
    return await import(/* @vite-ignore */ `/api/assets/${c.plugin}/${c.data.module}`)
  } catch (e) {
    console.warn('UI module failed to load', c, e)
    return null
  }
}

/**
 * Fetch and import every UI contribution.
 *
 * @returns {Promise<{renderers: object, attach: object, panels: object, toolcards: object,
 *   toolbar: object[], links: object[], commands: object[]}>}
 */
export async function loadExtensions() {
  const all = await contributions('').catch(() => [])
  const of = (point) => all.filter((c) => c.point === point)
  const out = {
    renderers: {},
    attach: {},
    panels: {},
    toolcards: {},
    toolbar: [],
    links: [],
    commands: [],
  }
  for (const c of of('ui.renderer')) {
    const mod = await load(c)
    if (mod?.mount && c.data.kind) {
      out.renderers[c.data.kind] = { mod, plugin: c.plugin, merge: c.data.merge === true }
      for (const k of c.data.also || []) {
        out.attach[k] = mod // events of kind k attach to a block of this module by foldKey
      }
    }
  }
  for (const c of of('ui.panel')) {
    const mod = await load(c)
    if (mod?.mount && c.data.id) {
      out.panels[c.data.id] = { ...c.data, mod, plugin: c.plugin }
    }
  }
  for (const c of of('ui.toolcard')) {
    const mod = await load(c)
    for (const tool of mod?.mount ? c.data.tools || [] : []) {
      out.toolcards[tool] = [...(out.toolcards[tool] || []), { mod, plugin: c.plugin }]
    }
  }
  for (const c of of('ui.toolbar')) {
    const mod = c.data.module ? await load(c) : null
    out.toolbar.push({ ...c.data, mod, plugin: c.plugin })
  }
  for (const c of of('ui.command')) {
    const mod = await load(c)
    if (typeof mod?.run === 'function' && c.data.name) {
      out.commands.push({ plugin: c.plugin, data: c.data, mod }) // buildRegistry validates names
    }
  }
  for (const c of of('ui.link')) {
    if (typeof c.data.href === 'string' && /^(\/|https?:)/.test(c.data.href)) {
      out.links.push({ title: c.data.title || c.data.href, href: c.data.href, plugin: c.plugin })
    }
  }
  return out
}

/**
 * A same-origin API URL usable in <img>, <iframe>, pdf.js. Unchanged: the sign-in cookie
 * authenticates it (the token is no longer put into URLs, where previews could read it).
 *
 * @param {string} path  e.g. "/api/blobs/<sha>"
 * @returns {string}
 */
export function tokenUrl(path) {
  return path
}

/**
 * Host API handed to plugin modules as `ctx.api`.
 *
 * @param {{session: string|null, panel?: string, openPanel: Function, closePanel: Function,
 *   savePanelState: Function, composer: object, openSettings?: Function,
 *   sendMessage?: Function, openChat?: Function}} host
 * @returns {object}
 */
export function makeApi({
  session,
  panel,
  openPanel,
  closePanel,
  savePanelState,
  composer,
  openSettings,
  sendMessage,
  openChat,
}) {
  return {
    session,
    /** Switch the UI to another chat or feed: openChat(sessionId). */
    openChat: (id) => openChat?.(id),
    /** Open Settings → Plugins with that plugin's card expanded (e.g. to set its roots). */
    openSettings: (pluginId) => openSettings?.(pluginId),
    /** Append a user event of a kind some plugin accepts (validated server-side). */
    postEvent: (kind, payload) => {
      if (!session) {
        return Promise.reject(new Error('no chat is open'))
      }
      return postEvent(session, kind, payload)
    },
    /** fetch() for the kernel API (sign-in cookie + the x-harness-request header). */
    fetch: (path, init = {}) =>
      fetch(path, {
        ...init,
        headers: { ...(init.headers || {}), ...REQUEST_HEADERS },
      }),
    url: tokenUrl,
    /**
     * Listen to the global stream over the page's one shared connection (see api.js onGlobal):
     * `const off = api.onGlobal('session', (e) => …)`. Prefer it to `new EventSource('/api/stream')`:
     * every EventSource holds one of the browser's 6 connections to the harness for good.
     */
    onGlobal: (type, fn) => onGlobal(type, fn),
    /** Show (and update) a side-pane panel, expanding the pane: openPanel('discovery.pdf', {paper_id}). */
    openPanel: (id, props) => openPanel(id, props, session),
    /** Collapse the pane if that panel is the tab on screen (tabs are fixed). */
    closePanel: (id) => closePanel(id ?? panel, session),
    /**
     * Panels only: remember live state (JSON) for this chat; the next mount (reload, chat switch)
     * gets it merged into props. Does not call update(). Cleared when openPanel sends new props.
     */
    savePanelState: (state) => (panel ? savePanelState(panel, state, session) : undefined),
    /**
     * Send a user message to the agent, as if typed: sendMessage(text, {images?, meta?, interrupt?}).
     * Idle, it starts a run; during a run it is queued for after the current tool step, unless
     * `interrupt` stops that step. Uses the chat's current settings; opens a chat if none is.
     */
    sendMessage: (text, opts = {}) =>
      sendMessage
        ? sendMessage(text, opts)
        : Promise.reject(new Error('sending is not available here')),
    /** The message box: attach({text, images, meta}) adds to it, focus() focuses it. */
    composer,
    /** A theme CSS variable, e.g. theme('muted'). */
    theme: (name) =>
      getComputedStyle(document.documentElement).getPropertyValue(`--${name}`).trim(),
  }
}
