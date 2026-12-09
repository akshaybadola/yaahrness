/**
 * Browser module for `notify.question` events (the `ask_user` tool): an answer form in the chat.
 * Single choice = radio buttons, `multi` = checkboxes, `allow_other` = a free-text field. The answer
 * is posted as a `notify.answer` user event; once one is in the log (`ctx.related`, grouped by qid
 * through `foldKey`) the card shows it and locks.
 *
 * Two payload shapes:
 *   one question:  {qid, question, choices, multi, allow_other}         -> answer {qid, answer}
 *   a form:        {qid, intro?, questions: [{id, question, ...}, ...]}  -> answer {qid, answers}
 *
 * Example (what the user sees for a form):
 *   I found two corpora on the VM…
 *   ❓ Q1 Which pool?        ( ) a  ( ) b  ( ) c  [Other…]
 *   ❓ Q2 Stratify on score? ( ) yes ( ) no        [Other…]
 *                                                  [Answer]
 */

import type { Mounted, RendererCtx, UiEvent } from '../../../sdk/ui.ts'

/** One question as the card draws it. */
export interface Item {
  id: string
  question: string
  choices?: unknown[]
  multi?: boolean
  allow_other?: boolean
  optional?: boolean
}

/** A `notify.question` payload (either shape). */
interface QuestionPayload {
  qid: string
  question?: string
  intro?: string
  choices?: unknown[]
  multi?: boolean
  allow_other?: boolean
  questions?: Item[]
}

type Answer = string | string[]
/** A `notify.answer` payload. */
interface AnswerPayload {
  qid: string
  answer?: Answer
  answers?: Record<string, Answer>
}

type Ctx = RendererCtx<QuestionPayload>

/** Group answers with their question. */
export const foldKey = (event: UiEvent): unknown => event.payload?.qid

/** The questions of a payload, the single-question shape as a one-item list. */
export const itemsOf = (p: QuestionPayload): Item[] =>
  Array.isArray(p.questions) && p.questions.length
    ? p.questions
    : [
        {
          id: '_',
          question: p.question ?? '',
          ...(p.choices ? { choices: p.choices } : {}),
          ...(p.multi !== undefined ? { multi: p.multi } : {}),
          ...(p.allow_other !== undefined ? { allow_other: p.allow_other } : {}),
        },
      ]

/** Show one answer value. */
const show = (a: Answer | null | undefined): string =>
  a == null ? '(no answer)' : Array.isArray(a) ? (a.length ? a.join(', ') : '(none selected)') : a
/** Mount the question card (docs/UI_CONTRACT.md); `related` holds its answer. */
export function mount(host: HTMLElement, ctx: Ctx): Mounted<Ctx> {
  const q = ctx.event.payload
  const form = Array.isArray(q.questions) && q.questions.length > 0
  const items = itemsOf(q)
  const root = document.createElement('div')
  root.className = 'pq-card'
  host.appendChild(root)
  let sending = false

  /** Latest answer payload in the log, or null. */
  const answerOf = (c: Ctx): AnswerPayload | null =>
    (c.related || []).filter((e) => e.kind === 'notify.answer').at(-1)?.payload ?? null

  /** Answers by question id from an answer payload (either shape). */
  const first = items[0] as Item
  /** The answers of an answer payload by question id (a single answer belongs to the first). */
  const byId = (p: AnswerPayload): Record<string, Answer | undefined> =>
    p.answers ? p.answers : { [first.id]: p.answer }

  /** Draw the card for the given context. */
  function render(c: Ctx) {
    root.replaceChildren()
    if (form && q.intro) {
      const intro = document.createElement('div')
      intro.className = 'pq-intro'
      intro.textContent = q.intro
      root.appendChild(intro)
    }
    const answered = answerOf(c)
    if (answered) {
      const got = byId(answered)
      for (const it of items) {
        const block = document.createElement('div')
        block.className = 'pq-item'
        const title = document.createElement('div')
        title.className = 'pq-question'
        title.textContent = `❓ ${it.question}`
        const done = document.createElement('div')
        done.className = 'pq-answer'
        done.textContent = `→ ${show(got[it.id])}`
        block.append(title, done)
        root.appendChild(block)
      }
      return
    }
    const el = document.createElement('form')
    const fields = items.map((it) => field(el, it))
    const button = document.createElement('button')
    button.type = 'submit'
    button.className = 'primary'
    button.textContent = 'Answer'
    const error = document.createElement('span')
    error.className = 'pq-error'
    const row = document.createElement('div')
    row.className = 'pq-submit'
    row.append(button, error)
    el.appendChild(row)
    el.addEventListener('submit', async (ev) => {
      ev.preventDefault()
      if (sending) {
        return
      }
      const answers: Record<string, Answer> = {}
      const missing: string[] = []
      for (const f of fields) {
        const v = f.value()
        if (v == null) {
          if (!f.item.optional) {
            missing.push(f.item.question)
          }
        } else {
          answers[f.item.id] = v
        }
      }
      if (missing.length) {
        error.textContent = items.length > 1 ? ` answer: ${missing.join('; ')}` : ''
        return
      }
      sending = true
      button.disabled = true
      error.textContent = ''
      try {
        await ctx.api.postEvent(
          'notify.answer',
          form ? { qid: q.qid, answers } : { qid: q.qid, answer: answers[first.id] },
        )
      } catch (e) {
        error.textContent = ` ${(e as Error).message}`
        button.disabled = false
      } finally {
        sending = false
      }
    })
    root.appendChild(el)
  }

  /**
   * One question's inputs, appended to the form.
   */
  function field(el: HTMLFormElement, it: Item): { item: Item; value(): Answer | null } {
    const box = document.createElement('fieldset')
    box.className = 'pq-item'
    const title = document.createElement('legend')
    title.className = 'pq-question'
    title.textContent = `❓ ${it.question}`
    box.appendChild(title)
    const name = `pq-${q.qid}-${it.id}`
    // old logged events may hold object choices: show their label
    /** Text of a choice; old logged events may hold objects. */
    const label = (c: unknown): string => {
      if (c && typeof c === 'object') {
        const o = c as Record<string, unknown>
        return String(
          o['label'] ?? o['value'] ?? o['text'] ?? o['name'] ?? o['title'] ?? JSON.stringify(c),
        )
      }
      return String(c)
    }
    const inputs = (it.choices || []).map(label).map((choice) => {
      const label = document.createElement('label')
      label.className = 'pq-choice'
      const input = document.createElement('input')
      input.type = it.multi ? 'checkbox' : 'radio'
      input.name = name
      input.value = choice
      label.append(input, ` ${choice}`)
      box.appendChild(label)
      return input
    })
    let other: HTMLInputElement | null = null
    if (it.allow_other !== false || !inputs.length) {
      const o = document.createElement('input')
      o.type = 'text'
      o.className = 'pq-other'
      o.placeholder = inputs.length ? 'Other…' : 'Your answer'
      box.appendChild(o)
      // typing an answer clears a single-choice selection, so the two never conflict
      o.addEventListener('input', () => {
        if (!it.multi && o.value.trim()) {
          inputs.forEach((i) => (i.checked = false))
        }
      })
      other = o
    }
    el.appendChild(box)
    return {
      item: it,
      /** The answer picked or typed: a text, a list (multi), or null. */
      value() {
        const picked = inputs.filter((i) => i.checked).map((i) => i.value)
        const typed = other?.value.trim() || ''
        const values = typed ? [...picked, typed] : picked
        if (!values.length) {
          return null
        }
        return it.multi ? values : typed || (picked[0] as string)
      },
    }
  }

  render(ctx)
  return {
    /** New related events (an answer arrived): redraw. */
    update(c: Ctx) {
      const changed = JSON.stringify(answerOf(c)) !== JSON.stringify(answerOf(ctx))
      ctx = c
      if (changed) {
        render(c)
      }
    },
    /** Removed from the chat. */
    destroy() {
      root.remove()
    },
  }
}
