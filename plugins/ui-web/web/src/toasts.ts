/**
 * Toast model for notifications (no React): which global-feed pings become a toast, and how long
 * a toast stays. The `notify` service logs one notification in the notifications session and
 * again in the caller's session when it names one (`payload.session`); the global feed
 * (`GET /api/stream`) pings both, so only one of them becomes a toast.
 *
 * Example:
 *   const t = toastFor({session: 's1', seq: 4, kind: 'notify', notify: {level: 'warn', title: 'Stall'}})
 *   // {id: 's1:4', session: 's1', level: 'warn', title: 'Stall', text: '', question: false, ttlMs: 10000}
 */
import { own } from './util.ts'

export type ToastLevel = 'info' | 'warn' | 'critical'

/** A toast on screen. */
export interface Toast {
  id: string
  session: string
  level: ToastLevel
  title: string
  text: string
  question: boolean
  ttlMs: number
}

/** One global-feed ping (`GET /api/stream`, event `session`). */
export interface Ping {
  session: string
  seq: number
  kind: string
  notify?: { level?: string; title?: string; text?: string; qid?: string; session?: string }
}

/** How long a toast stays, by level; 0 = until dismissed. */
export const TTL_MS: Record<ToastLevel, number> = { info: 6000, warn: 10000, critical: 0 }

/** Is it a toast level? (own keys only: a level `constructor` is not one) */
const isLevel = (x: unknown): x is ToastLevel => own(TTL_MS, x) !== undefined

/** localStorage key: toast notifications from the open chat too ('1'). */
export const TOAST_ALWAYS_KEY = 'harness.toasts.always'

/** Whether this browser wants toasts from the open chat too. */
export function toastAlways(): boolean {
  try {
    return localStorage.getItem(TOAST_ALWAYS_KEY) === '1'
  } catch {
    return false
  }
}

/**
 * Remember the open-chat toast preference in this browser.
 */
export function setToastAlways(on: boolean): void {
  try {
    localStorage.setItem(TOAST_ALWAYS_KEY, on ? '1' : '0')
  } catch {
    // storage unavailable: the default applies
  }
}

/**
 * Whether a toast is shown, given where the user is. A notification in the chat that is open
 * and visible is already on screen (its card), so it toasts only when it is critical or the
 * browser asks for toasts from the open chat too.
 *
 * @param toast  from toastFor
 */
export function shouldShow(
  toast: Toast | null,
  {
    activeId,
    visible,
    always = false,
  }: { activeId: string | null; visible: boolean; always?: boolean },
): toast is Toast {
  if (!toast) {
    return false
  }
  const here = visible && toast.session === activeId
  return !here || always || toast.level === 'critical'
}

/** Most toasts shown at once (oldest dropped). */
export const MAX_TOASTS = 5

/**
 * The toast for one global-feed ping, or null when it is not one.
 *
 * @returns {id, session, level, title, text, question, ttlMs}
 */
export function toastFor(ping: Ping | null | undefined): Toast | null {
  const n = ping?.notify
  if (ping?.kind !== 'notify' || !n) {
    return null
  }
  // logged twice when it names a session: toast the copy in that session (click opens it)
  if (n.session && ping.session !== n.session) {
    return null
  }
  const level = isLevel(n.level) ? n.level : 'info'
  return {
    id: `${ping.session}:${ping.seq}`,
    session: ping.session,
    level,
    title: n.title || '(notification)',
    text: n.text || '',
    question: !!n.qid,
    // a question waits for an answer: keep it like a critical one
    ttlMs: n.qid ? 0 : TTL_MS[level],
  }
}

/**
 * Add a toast to a list: newest last, no duplicates, at most MAX_TOASTS.
 */
export function pushToast(list: Toast[], toast: Toast): Toast[] {
  if (list.some((t) => t.id === toast.id)) {
    return list
  }
  return [...list, toast].slice(-MAX_TOASTS)
}
