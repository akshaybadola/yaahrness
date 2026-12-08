/**
 * notify plugin: one place for "tell the human". Provides the `notify` service and a READ tool.
 *
 * A notification is logged as a `notify` event in the notifications session (and in the
 * caller's session, if given), emitted as an ephemeral `notify` event for live UIs, and handed to
 * every registered sender. No delivery channel ships here: a Telegram or email plugin registers one
 * with `k.services.get('notify').addSender(fn)`.
 *
 * The `ask_user` tool asks the human a question and waits for the answer (or a timeout). The
 * question is logged as `notify.question` and sent like a notification; a UI answers with
 * `POST /api/sessions/:id/events {kind: "notify.answer", payload: {qid, answer}}` (logged, actor
 * user). The tool returns the answer, or "no answer" after `timeout_s`.
 *
 * Example:
 *   const notify = k.services.get('notify')
 *   notify.send({ level: 'warn', title: 'run r1 stalled', text: 'no progress for 30 min' })
 *   notify.addSender(async (n) => postToTelegram(`${n.level}: ${n.title}\n${n.text}`))
 */
import fs from 'node:fs'
import path from 'node:path'

export default {
  /**
   * Plugin entry point.
   *
   * @param {object} k  kernel API object
   */
  setup(k) {
    const title = k.config.sessionTitle || 'Notifications'
    k.settings.effective(() => ({ sessionTitle: title }))
    const stateFile = path.join(k.dataDir, 'state.json')
    const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {}
    const senders = []

    /**
     * The notifications session (created once; its id is kept in state.json).
     *
     * @returns {string}
     */
    function home() {
      const have = state.session && k.log.open(state.session)
      if (have) {
        // made before feeds existed: mark it once (the user can still change it with a meta event)
        if (!have.feed && !state.feedMarked) {
          k.log.append(state.session, 'meta', { feed: true })
        }
        if (!state.feedMarked) {
          state.feedMarked = true
          fs.writeFileSync(stateFile, JSON.stringify(state))
        }
        return state.session
      }
      // a feed: listed apart from chats in the UI, no composer
      state.session = k.log.create({ title, meta: { feed: true } }).id
      state.feedMarked = true
      fs.writeFileSync(stateFile, JSON.stringify(state))
      return state.session
    }

    const service = {
      /**
       * Send a notification.
       *
       * @param {{level?: 'info'|'warn'|'critical', title: string, text?: string,
       *   session?: string, data?: object, source?: string}} n  `source`: who sends it, shown
       *   on the card (e.g. "train-ops", "agent", "scheduler")
       * @returns {object} the payload as logged
       */
      send(n) {
        const payload = {
          level: n.level || 'info',
          title: n.title,
          text: n.text || '',
          ...(n.data ? { data: n.data } : {}),
          ...(n.session ? { session: n.session } : {}),
          ...(typeof n.source === 'string' && n.source ? { source: n.source.slice(0, 40) } : {}),
        }
        const main = home()
        const targets = [main, ...(n.session && n.session !== main ? [n.session] : [])]
        for (const s of targets) {
          k.log.append(s, 'notify', payload)
          k.events.emit(s, 'notify', payload)
        }
        for (const send of senders) {
          Promise.resolve()
            .then(() => send(payload))
            .catch((e) => k.logger(`sender failed: ${e.message}`))
        }
        return payload
      },
      /**
       * Answer a pending `ask_user` question from a channel (e.g. a Telegram reply). The answer
       * is logged as `notify.answer` in the question's session with `actor` = the channel.
       *
       * @param {string} qid
       * @param {string|string[]|Object<string, string|string[]>} answer  several choices for a
       *   `multi` question; for a form of several questions an object {questionId: answer}
       * @param {string} [by]  channel name, e.g. "telegram"
       * @returns {boolean} false when no question with that qid is waiting
       */
      answer(qid, answer, by = 'channel') {
        const q = questions.get(qid)
        if (!q) {
          return false
        }
        const one = (a) => (Array.isArray(a) ? a.map(String) : String(a))
        const body =
          answer && typeof answer === 'object' && !Array.isArray(answer)
            ? { answers: Object.fromEntries(Object.entries(answer).map(([i, a]) => [i, one(a)])) }
            : { answer: one(answer) }
        // the channel is in `via`; the actor is this plugin (a plugin cannot pick any actor)
        k.log.append(q.session, 'notify.answer', { qid, ...body, via: by })
        return true
      },
      /**
       * Register a delivery channel; `fn(payload)` may be async, errors are logged.
       *
       * @param {(payload: object) => any} fn
       */
      addSender(fn) {
        senders.push(fn)
      },
      /** Id of the notifications session. */
      session: () => home(),
    }
    k.services.provide('notify', service)

    // the web UI draws notify.question events as an answer form (ui/question.js)
    k.assets('ui')
    k.contribute('ui.renderer', {
      kind: 'notify.question',
      module: 'question.js',
      also: ['notify.answer'],
    })
    // notifications as cards (level, time, source, VM/run, link to the chat it is about)
    k.contribute('ui.renderer', { kind: 'notify', module: 'notice.js' })

    const waiting = new Map() // qid -> resolve(answer payload)
    const questions = new Map() // qid -> {session} while waiting
    k.events.acceptUser('notify.answer', {
      /**
       * An answer names the question and carries text (or a list of choices), or, for a form of
       * several questions, `answers` {questionId: text | list}.
       */
      validate(p) {
        const ok = (a) =>
          typeof a === 'string' || (Array.isArray(a) && a.every((x) => typeof x === 'string'))
        const form =
          p.answers && typeof p.answers === 'object' && !Array.isArray(p.answers)
            ? Object.values(p.answers).every(ok)
            : false
        if (typeof p.qid !== 'string' || !(form || ok(p.answer))) {
          throw new Error(
            'payload must be {qid: string, answer: string | string[]} or ' +
              '{qid: string, answers: {[id]: string | string[]}}',
          )
        }
      },
    })
    k.events.on('notify.answer', (e) => {
      const done = waiting.get(e.payload.qid)
      if (done) {
        waiting.delete(e.payload.qid)
        done(e.payload)
      }
    })

    k.context.add({
      id: 'notify',
      requiresTools: true,
      /** Tells the model to ask through ask_user, so the UI draws a form. */
      system: () =>
        'When you need a decision from the user (pick an option, confirm a plan, fill in a value), ' +
        'call the ask_user tool rather than writing the options as text and ending your turn: ' +
        'text is shown as plain prose, only ask_user draws an answer form. Several related ' +
        'questions go in one call as `questions` (each with `choices`, and `multi` where several ' +
        'apply); put the findings the user needs to decide in `intro`.',
    })

    k.tools.register({
      name: 'ask_user',
      tier: 'READ',
      timeoutMs: 0,
      description:
        'Ask the user one or more questions as an answer form (radio buttons, checkboxes, free ' +
        'text); blocks until answered or timeout. Use it instead of ending your turn with ' +
        'lettered options or a yes/no question. Give either `question` (one) or `questions` ' +
        '(several, answered together in one form), plus optional `intro` (plain-text context shown ' +
        'above). Per question: `choices` when the answer is one of a few options, `multi: true` ' +
        'to allow several, `allow_other: false` to forbid free text. Use notify for status updates.',
      parameters: {
        type: 'object',
        properties: {
          intro: { type: 'string', description: 'context shown above the questions' },
          question: { type: 'string' },
          choices: { type: 'array', items: { type: 'string' } },
          multi: { type: 'boolean' },
          allow_other: { type: 'boolean' },
          questions: {
            type: 'array',
            minItems: 1,
            maxItems: 10,
            items: {
              type: 'object',
              required: ['question'],
              properties: {
                id: { type: 'string', description: 'key in the answer (default q1, q2…)' },
                question: { type: 'string' },
                choices: { type: 'array', items: { type: 'string' } },
                multi: { type: 'boolean' },
                allow_other: { type: 'boolean' },
                optional: { type: 'boolean', description: 'may be left unanswered' },
              },
            },
          },
          timeout_s: { type: 'integer', minimum: 10, maximum: 86400 },
        },
      },
      /** Log the question, notify, and wait for a `notify.answer` with its qid. */
      async run(args, ctx) {
        const qid = `q-${ctx.callId}`
        const timeout = (args.timeout_s || 600) * 1000
        const form = Array.isArray(args.questions) && args.questions.length > 0
        if (!form && typeof args.question !== 'string') {
          throw new Error('give `question` or a non-empty `questions` list')
        }
        const items = normalize(form ? args.questions : [args])
        // a single question keeps the old flat payload; a form adds `questions` (and `intro`)
        const { id: _id, optional: _opt, ...flat } = items[0]
        const question = form
          ? { qid, question: args.intro || items[0].question, intro: args.intro, questions: items }
          : { qid, ...flat }
        k.log.append(ctx.session, 'notify.question', question)
        questions.set(qid, { session: ctx.session })
        service.send({
          level: 'warn',
          title: form ? `${items.length} questions from the agent` : 'question from the agent',
          text: form ? items.map((q) => `- ${q.question}`).join('\n') : args.question,
          session: ctx.session,
          source: 'agent',
          data: question,
        })
        const answer = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            waiting.delete(qid)
            resolve(null)
          }, timeout)
          waiting.set(qid, (p) => {
            clearTimeout(timer)
            resolve(p)
          })
          ctx.signal?.addEventListener('abort', () => {
            clearTimeout(timer)
            waiting.delete(qid)
            resolve(null)
          })
        })
        questions.delete(qid)
        if (!answer) {
          return { content: `no answer within ${timeout / 1000}s`, data: { qid, answered: false } }
        }
        const show = (a) =>
          a == null ? '(no answer)' : Array.isArray(a) ? (a.length ? a.join(', ') : '(none selected)') : a
        if (!form) {
          const a = answer.answer ?? Object.values(answer.answers || {})[0]
          return { content: show(a), data: { qid, answered: true, answer: a } }
        }
        // a form: answers by id (a channel may answer a form with one plain `answer`: the first)
        const answers = answer.answers || { [items[0].id]: answer.answer }
        return {
          content: items.map((q) => `${q.id}. ${q.question}\n→ ${show(answers[q.id])}`).join('\n'),
          data: { qid, answered: true, answers },
        }
      },
    })

    /**
     * Questions with defaults and unique ids.
     *
     * @param {object[]} list  [{id?, question, choices?, multi?, allow_other?, optional?}]
     * @returns {object[]}
     */
    function normalize(list) {
      /** A choice as a label: models sometimes send {label, description} instead of a string. */
      const label = (c) =>
        c && typeof c === 'object'
          ? String(c.label ?? c.value ?? c.text ?? c.name ?? c.title ?? JSON.stringify(c))
          : String(c)
      const seen = new Set()
      return list.map((q, i) => {
        let id = String(q.id || `q${i + 1}`)
        while (seen.has(id)) {
          id += '_'
        }
        seen.add(id)
        const choices = (Array.isArray(q.choices) ? q.choices : []).map(label)
        return {
          id,
          question: String(q.question),
          choices,
          multi: !!q.multi && choices.length > 0,
          allow_other: q.allow_other ?? true,
          optional: !!q.optional,
        }
      })
    }

    k.tools.register({
      name: 'notify',
      tier: 'READ',
      description:
        'Send a non-blocking notification to the user (logged; delivered by the configured channels).',
      parameters: {
        type: 'object',
        required: ['message'],
        properties: {
          message: { type: 'string' },
          level: { type: 'string', enum: ['info', 'warn', 'critical'] },
        },
      },
      /** Run the notify tool. */
      run(args, ctx) {
        service.send({
          level: args.level || 'info',
          title: 'agent',
          text: args.message,
          session: ctx.session,
          source: 'agent',
        })
        return 'notified'
      },
    })
  },
}
