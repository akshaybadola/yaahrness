/**
 * A compaction in the chat, drawn like a tool call: a header line (what was summarized, why, what
 * was kept word for word, what it cost) and, opened, the four parts the model gets in place of the
 * summarized events, in full: the goal, the notes, what the user wrote, the pinned request. The
 * parts come from the kernel when the card is opened (GET agent-loop summaries/:seq), built by the
 * code that builds the model's request, so this is what the model saw.
 *
 * Example:
 *   <SummaryCard m={{ role: 'summary', seq: 212, compaction: {trigger: 'manual', ...} }} chatId={id} />
 */
import { memo, useState } from 'react'
import * as api from './api.ts'
import type { SummaryView } from './api.ts'
import type { SummaryMsg } from './types.ts'

/** Tokens as "104k" (or the plain number under a thousand). */
const k = (n: unknown) =>
  typeof n === 'number' ? (n >= 1000 ? `${Math.round(n / 1000)}k` : `${n}`) : '?'

/** Why the compaction ran, in a few words. */
function triggerText(c: Record<string, any>): string {
  if (c['trigger'] === 'manual') {
    return 'manual'
  }
  if (c['trigger'] === 'messages') {
    return `automatic · ${c['messages']} messages > ${c['limitMessages']}`
  }
  return `automatic · ≈${k(c['tokens'])} > ${k(c['limitTokens'])} tokens`
}

/** The goal line under the header. */
function goalText(g: Record<string, any> | null | undefined): { text: string; warn: boolean } {
  if (!g) {
    return { text: 'goal: not recorded (summary written before goals were kept)', warn: false }
  }
  const parts = [
    g['lines'] ? `goal: ${g['lines']} line${g['lines'] === 1 ? '' : 's'}` : 'goal: none recorded',
    g['carried'] ? 'carried over unchanged (the notes had none)' : '',
    g['dropped'] ? `${g['dropped']} dropped (no user message cited)` : '',
  ].filter(Boolean)
  return { text: parts.join(' · '), warn: !g['lines'] || !!g['carried'] || !!g['dropped'] }
}

/** One section of the model's view: closed by default, the text never cut. */
function Part({ title, note, children }: { title: string; note?: string; children: string }) {
  return (
    <details className="tool-output">
      <summary>
        {title}
        {note ? <span className="tool-preview"> · {note}</span> : null}
      </summary>
      <pre className="tool-out summary-full">{children}</pre>
    </details>
  )
}

export default memo(function SummaryCard({ m, chatId }: { m: SummaryMsg; chatId: string | null }) {
  const [view, setView] = useState<SummaryView | null>(null)
  const [error, setError] = useState('')
  const c = m.compaction
  const old = m.summary
  const range = c?.['range'] as { from: number; upto: number } | undefined
  const upto = range?.upto ?? old?.['upto']
  const from = range ? range.from : typeof old?.['from'] === 'number' ? old['from'] + 1 : null
  const goal = goalText(c ? c['goal'] : old?.['goal'])
  const nParts = Array.isArray(c?.['summaries']) ? c['summaries'].length : 0
  const parts = nParts > 1 ? `${nParts} parts` : ''
  const merged = c?.['merge']
    ? `merged ${c['merge'].count} older notes`
    : old?.['merged']
      ? 'merge'
      : ''
  /** Fetch the model's view the first time the card is opened. */
  const load = (open: boolean) => {
    if (!open || view || !chatId) {
      return
    }
    api
      .summaryView(chatId, m.seq)
      .then(setView)
      .catch((e: Error) => setError(e.message))
  }
  return (
    <div className="tool done summary-card">
      <div className="tool-head">
        <span>
          🗜 Compacted
          {from != null && upto != null ? ` · events #${from}–#${upto}` : ''}
          {from == null && upto != null ? ` · events up to #${upto}` : ''}
          {parts ? ` · ${parts}` : ''}
          {merged ? ` · ${merged}` : ''}
        </span>
        <span className="chip">
          {c ? triggerText(c) : old?.['manual'] ? 'manual' : 'automatic'}
        </span>
      </div>
      {c && (
        <div className="summary-line">
          kept the last {c['keptMessages']} messages word for word
          {c['keptFrom'] ? ` (from #${c['keptFrom']})` : ''} · context ≈{k(c['before'])} →{' '}
          {k(c['after'])} tokens
        </div>
      )}
      <div className={`summary-line${goal.warn ? ' warn' : ''}`}>{goal.text}</div>
      <details onToggle={(e) => load((e.currentTarget as HTMLDetailsElement).open)}>
        <summary>What the model gets instead of those events</summary>
        {error && <div className="tool-note error">{error}</div>}
        {!view && !error && <div className="tool-note">loading…</div>}
        {view && (
          <>
            {view.sections.goal.length > 0 && (
              <Part
                title="Goal and constraints"
                note={`${view.sections.goal.length} lines, each citing a user message`}
              >
                {view.sections.goal.join('\n')}
              </Part>
            )}
            {view.sections.notes && (
              <Part title="Notes (written by the model)">{view.sections.notes}</Part>
            )}
            {view.sections.said && (
              <Part
                title="What the user wrote (copied from the log)"
                note={`${view.sections.said.count} messages${view.sections.said.leftOut ? `, ${view.sections.said.leftOut} left out` : ''}`}
              >
                {view.sections.said.text}
              </Part>
            )}
            {view.sections.pinned.map((t, i) => (
              <Part key={i} title="Pinned request, word for word">
                {t}
              </Part>
            ))}
            {view.legacy && (
              <div className="summary-note">
                Written in the first summary format: the model sees these notes as one message,
                without a goal section or the user&apos;s own words.
              </div>
            )}
            <div className="summary-note">
              This is the view as of this point in the chat; later compactions replace it. The
              events themselves stay in the log.
            </div>
          </>
        )}
      </details>
    </div>
  )
})
