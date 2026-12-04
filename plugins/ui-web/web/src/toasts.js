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

/** How long a toast stays, by level; 0 = until dismissed. */
export const TTL_MS = { info: 6000, warn: 10000, critical: 0 }

/** Most toasts shown at once (oldest dropped). */
export const MAX_TOASTS = 5

/**
 * The toast for one global-feed ping, or null when it is not one.
 *
 * @param {{session: string, seq: number, kind: string, notify?: object}} ping
 * @returns {object|null}  {id, session, level, title, text, question, ttlMs}
 */
export function toastFor(ping) {
  const n = ping?.notify
  if (ping?.kind !== 'notify' || !n) {
    return null
  }
  // logged twice when it names a session: toast the copy in that session (click opens it)
  if (n.session && ping.session !== n.session) {
    return null
  }
  const level = TTL_MS[n.level] !== undefined ? n.level : 'info'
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
 *
 * @param {object[]} list
 * @param {object} toast
 * @returns {object[]}
 */
export function pushToast(list, toast) {
  if (list.some((t) => t.id === toast.id)) {
    return list
  }
  return [...list, toast].slice(-MAX_TOASTS)
}
