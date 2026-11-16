import { useEffect, useRef, useState } from 'react'
import { agentStatus, getEvents, streamUrl } from './api.js'

// Loads a session's events, then follows its SSE stream. Ephemeral events (deltas, tool output, run
// state) are batched so a fast stream does not re-render on every chunk.
export function useSession(id) {
  const [events, setEvents] = useState([])
  const [live, setLive] = useState({ progress: {}, draft: null })
  const [running, setRunning] = useState(false)
  const [error, setError] = useState('')
  const liveRef = useRef({ progress: {}, draft: null })
  const evRef = useRef([])

  useEffect(() => {
    let es, raf = 0, closed = false
    evRef.current = []
    liveRef.current = { progress: {}, draft: null }
    setEvents([]); setLive({ progress: {}, draft: null }); setRunning(false); setError('')
    if (!id) return
    const flush = () => { raf = 0; setLive({ progress: { ...liveRef.current.progress }, draft: liveRef.current.draft }) }
    const schedule = () => { if (!raf) raf = setTimeout(flush, 60) }
    const addEvent = (ev) => {
      const last = evRef.current.at(-1)?.seq ?? 0
      if (ev.seq <= last) return
      evRef.current = [...evRef.current, ev]
      setEvents(evRef.current)
      if (ev.kind === 'assistant' && liveRef.current.draft?.stream === ev.payload.stream) { liveRef.current.draft = null; schedule() }
      if (ev.kind === 'tool_result' && liveRef.current.progress[ev.payload.call_id]) { delete liveRef.current.progress[ev.payload.call_id]; schedule() }
    }
    ;(async () => {
      try {
        const [{ events: first }, st] = await Promise.all([getEvents(id), agentStatus(id)])
        if (closed) return
        evRef.current = first
        setEvents(first)
        setRunning(!!st.running)
        const since = first.at(-1)?.seq ?? 0
        es = new EventSource(streamUrl(id, since))
        es.addEventListener('event', (m) => addEvent(JSON.parse(m.data)))
        es.addEventListener('ephemeral', (m) => {
          const { type, data } = JSON.parse(m.data)
          if (type === 'delta') {
            const d = liveRef.current.draft?.stream === data.stream ? liveRef.current.draft : { stream: data.stream, content: '', reasoning: '' }
            liveRef.current.draft = { ...d, content: d.content + (data.text || ''), reasoning: d.reasoning + (data.reasoning || '') }
            schedule()
          } else if (type === 'progress') {
            const o = liveRef.current.progress[data.call_id] || { stdout: '', stderr: '' }
            const key = data.stream === 'stderr' ? 'stderr' : 'stdout'
            liveRef.current.progress[data.call_id] = { ...o, [key]: (o[key] + (data.text || '')).slice(-20000) }
            schedule()
          } else if (type === 'run') {
            setRunning(data.state === 'started')
            if (data.state === 'finished') { liveRef.current.draft = null; schedule() }
          }
        })
      } catch (e) { if (!closed) setError(e.message) }
    })()
    return () => { closed = true; es?.close(); clearTimeout(raf) }
  }, [id])

  return { events, live, running, error, setRunning }
}
