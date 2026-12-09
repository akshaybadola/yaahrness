/**
 * React hook that loads a session's events and follows its live stream.
 *
 * Example:
 *   const { events, live, running, error } = useSession(sessionId)
 *   const messages = fold(events, live)     // see events.js
 */
import { useEffect, useRef, useState } from 'react'
import { agentStatus, getEvents, streamUrl } from './api.ts'
import type { QueuedMessage } from './api.ts'
import type { LiveState, UiEvent } from './types.ts'

/* eslint-disable @typescript-eslint/no-explicit-any -- ephemeral payloads come from plugins */

/** What useSession returns. */
export interface SessionView {
  events: UiEvent[]
  live: LiveState
  running: boolean
  queued: QueuedMessage[]
  error: string
  setRunning: (running: boolean) => void
}

/** Characters of live tool output kept per stream. */
const PROGRESS_LIMIT = 20000

/**
 * Loads a session's events, then follows its SSE stream. Ephemeral events (deltas, tool output, run
 * state) are batched so a fast stream does not re-render on every chunk.
 *
 * @param id  session id (null = nothing selected)
 */
export function useSession(id: string | null): SessionView {
  const [events, setEvents] = useState<UiEvent[]>([])
  const [live, setLive] = useState<LiveState>({ progress: {}, draft: null })
  const [running, setRunning] = useState(false)
  const [queued, setQueued] = useState<QueuedMessage[]>([]) // messages waiting for the agent (not in the log yet)
  const [error, setError] = useState('')
  const liveRef = useRef<LiveState>({ progress: {}, draft: null })
  const eventsRef = useRef<UiEvent[]>([])

  useEffect(() => {
    let source: EventSource | null = null
    let timer: ReturnType<typeof setTimeout> | 0 = 0
    let closed = false
    eventsRef.current = []
    liveRef.current = { progress: {}, draft: null }
    setEvents([])
    setLive({ progress: {}, draft: null })
    setRunning(false)
    setQueued([])
    setError('')
    if (!id) {
      return undefined
    }
    const sid = id

    /** Publish the ephemeral state to React. */
    function flush() {
      timer = 0
      setLive({
        progress: { ...liveRef.current.progress },
        draft: liveRef.current.draft,
        retry: liveRef.current.retry,
      })
    }

    /** Publish soon (batches bursts of deltas into one render). */
    function schedule() {
      if (!timer) {
        timer = setTimeout(flush, 60)
      }
    }

    /** Add a persisted event (ignoring duplicates) and drop live state it supersedes. */
    function addEvent(event: UiEvent) {
      const last = eventsRef.current.at(-1)?.seq ?? 0
      if (event.seq <= last) {
        return
      }
      eventsRef.current = [...eventsRef.current, event]
      setEvents(eventsRef.current)
      if (event.kind === 'assistant' || event.kind === 'error') {
        liveRef.current.retry = null
      }
      if (event.kind === 'assistant' && liveRef.current.draft?.stream === event.payload.stream) {
        liveRef.current.draft = null
        schedule()
      }
      if (event.kind === 'tool_result' && liveRef.current.progress[event.payload.call_id]) {
        delete liveRef.current.progress[event.payload.call_id]
        schedule()
      }
    }

    /** Handle one ephemeral event: streamed text, tool output or run state. */
    function addEphemeral({ type, data }: { type: string; data: any }) {
      if (type === 'retry') {
        // the model call is waiting before another attempt (429 / transient error)
        liveRef.current.retry = { ...data, until: Date.now() + (data.waitMs || 0) }
        schedule()
      } else if (type === 'delta') {
        liveRef.current.retry = null
        const current = liveRef.current.draft
        const draft =
          current && current.stream === data.stream
            ? current
            : { stream: data.stream, content: '', reasoning: '' }
        liveRef.current.draft = {
          ...draft,
          content: draft.content + (data.text || ''),
          reasoning: draft.reasoning + (data.reasoning || ''),
        }
        schedule()
      } else if (type === 'progress') {
        const previous = liveRef.current.progress[data.call_id] || { stdout: '', stderr: '' }
        const key = data.stream === 'stderr' ? 'stderr' : 'stdout'
        liveRef.current.progress[data.call_id] = {
          ...previous,
          [key]: (previous[key] + (data.text || '')).slice(-PROGRESS_LIMIT),
        }
        schedule()
      } else if (type === 'ui.open') {
        // a tool asked the UI to open a plugin panel (e.g. open_paper): App listens for this
        window.dispatchEvent(
          new CustomEvent('harness:ui.open', { detail: { session: sid, ...data } }),
        )
      } else if (type === 'queue') {
        setQueued(data.items || [])
      } else if (type === 'run') {
        setRunning(data.state === 'started')
        if (data.state === 'finished') {
          liveRef.current.retry = null
          liveRef.current.draft = null
          schedule()
        }
      }
    }

    /** Load history, then subscribe to the live stream from where the history ended. */
    async function connect() {
      try {
        const [{ events: first }, status] = await Promise.all([getEvents(sid), agentStatus(sid)])
        if (closed) {
          return
        }
        eventsRef.current = first
        setEvents(first)
        setRunning(!!status.running)
        setQueued(status.queued || [])
        const since = first.at(-1)?.seq ?? 0
        source = new EventSource(streamUrl(sid, since))
        source.addEventListener('event', (message) => addEvent(JSON.parse(message.data)))
        source.addEventListener('ephemeral', (message) => addEphemeral(JSON.parse(message.data)))
      } catch (failure) {
        if (!closed) {
          setError((failure as Error).message)
        }
      }
    }

    connect()
    return () => {
      closed = true
      source?.close()
      if (timer) {
        clearTimeout(timer)
      }
    }
  }, [id])

  return { events, live, running, queued, error, setRunning }
}
