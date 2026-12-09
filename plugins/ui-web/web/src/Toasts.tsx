/**
 * Toasts for notifications (`notify` events) in any session, from the global feed
 * (`GET /api/stream`), bottom right. Info and warn toasts fade after a while, critical ones and
 * `ask_user` questions stay until closed. Clicking a toast opens its chat. A notification in the
 * chat that is open and visible toasts only when it is critical or the browser setting "toast
 * notifications from the open chat too" is on (`shouldShow`).
 *
 * Example:
 *   <Toasts activeId={activeId} onOpenSession={setActiveId} />
 */
import { useEffect, useRef, useState } from 'react'
import * as api from './api.ts'
import { pushToast, shouldShow, toastAlways, toastFor } from './toasts.ts'
import type { Ping, Toast } from './toasts.ts'

interface Props {
  activeId: string | null
  onOpenSession: (id: string) => void
}
/** The toast stack. */
export default function Toasts({ activeId, onOpenSession }: Props) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const active = useRef(activeId)
  active.current = activeId
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>())

  /** Remove one toast and its timer. */
  const close = (id: string) => {
    clearTimeout(timers.current.get(id))
    timers.current.delete(id)
    setToasts((l) => l.filter((t) => t.id !== id))
  }

  useEffect(() => {
    const off = api.onGlobal('session', (e) => {
      let ping: Ping
      try {
        ping = JSON.parse(e.data)
      } catch {
        return
      }
      const t = toastFor(ping)
      const where = {
        activeId: active.current,
        visible: document.visibilityState === 'visible',
        always: toastAlways(),
      }
      if (!shouldShow(t, where)) {
        return
      }
      setToasts((l) => pushToast(l, t))
      if (t.ttlMs > 0 && !timers.current.has(t.id)) {
        timers.current.set(
          t.id,
          setTimeout(() => close(t.id), t.ttlMs),
        )
      }
    })
    const all = timers.current
    return () => {
      off()
      for (const h of all.values()) {
        clearTimeout(h)
      }
      all.clear()
    }
  }, [])

  if (!toasts.length) {
    return null
  }
  return (
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`toast toast-${t.level}`}
          onClick={() => {
            onOpenSession(t.session)
            close(t.id)
          }}
          title="Open the chat"
        >
          <div className="toast-head">
            <span className="toast-title">
              {t.question ? 'Question: ' : ''}
              {t.title}
            </span>
            <button
              className="toast-close"
              aria-label="Dismiss"
              onClick={(e) => {
                e.stopPropagation()
                close(t.id)
              }}
            >
              ×
            </button>
          </div>
          {t.text && <div className="toast-text">{t.text}</div>}
        </div>
      ))}
    </div>
  )
}
