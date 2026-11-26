/**
 * Browser module for `notify.question` events (the `ask_user` tool): an answer form in the chat.
 * Single choice = radio buttons, `multi` = checkboxes, `allow_other` = a free-text field. The answer
 * is posted as a `notify.answer` user event; once one is in the log (`ctx.related`, grouped by qid
 * through `foldKey`) the card shows it and locks.
 *
 * Example (what the user sees):
 *   ❓ Which dataset first?
 *   ( ) ASAP  ( ) ELLIPSE  [Other…        ]  [Answer]
 */

/** Group answers with their question. */
export const foldKey = (event) => event.payload?.qid

/**
 * @param {HTMLElement} host
 * @param {{event: object, related?: object[], api: object}} ctx
 * @returns {{update: Function, destroy: Function}}
 */
export function mount(host, ctx) {
  const q = ctx.event.payload
  const root = document.createElement('div')
  root.className = 'pq-card'
  host.appendChild(root)
  let sending = false

  /** Answer in the log (the latest one), or null. */
  const answerOf = (c) =>
    (c.related || []).filter((e) => e.kind === 'notify.answer').at(-1)?.payload.answer ?? null

  /** Draw the card for the given context. */
  function render(c) {
    root.replaceChildren()
    const title = document.createElement('div')
    title.className = 'pq-question'
    title.textContent = `❓ ${q.question}`
    root.appendChild(title)
    const answer = answerOf(c)
    if (answer !== null) {
      const done = document.createElement('div')
      done.className = 'pq-answer'
      const list = Array.isArray(answer) ? answer : [answer]
      done.textContent = `→ ${list.length ? list.join(', ') : '(none selected)'}`
      root.appendChild(done)
      return
    }
    const form = document.createElement('form')
    const name = `pq-${q.qid}`
    const inputs = (q.choices || []).map((choice) => {
      const label = document.createElement('label')
      label.className = 'pq-choice'
      const input = document.createElement('input')
      input.type = q.multi ? 'checkbox' : 'radio'
      input.name = name
      input.value = choice
      label.append(input, ` ${choice}`)
      form.appendChild(label)
      return input
    })
    let other = null
    if (q.allow_other !== false || !inputs.length) {
      other = document.createElement('input')
      other.type = 'text'
      other.className = 'pq-other'
      other.placeholder = inputs.length ? 'Other…' : 'Your answer'
      form.appendChild(other)
      // typing an answer clears a single-choice selection, so the two never conflict
      other.addEventListener('input', () => {
        if (!q.multi && other.value.trim()) {
          inputs.forEach((i) => (i.checked = false))
        }
      })
    }
    const button = document.createElement('button')
    button.type = 'submit'
    button.className = 'primary'
    button.textContent = 'Answer'
    const error = document.createElement('span')
    error.className = 'pq-error'
    form.append(button, error)
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault()
      const picked = inputs.filter((i) => i.checked).map((i) => i.value)
      const typed = other?.value.trim() || ''
      const values = typed ? [...picked, typed] : picked
      if (!values.length || sending) {
        return
      }
      sending = true
      button.disabled = true
      try {
        await ctx.api.postEvent('notify.answer', {
          qid: q.qid,
          answer: q.multi ? values : typed || picked[0],
        })
      } catch (e) {
        error.textContent = ` ${e.message}`
        button.disabled = false
      } finally {
        sending = false
      }
    })
    root.appendChild(form)
  }

  render(ctx)
  return {
    /** New related events (an answer arrived): redraw. */
    update(c) {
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
