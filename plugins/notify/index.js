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
       * @param {string|string[]} answer  several choices for a `multi` question
       * @param {string} [by]  channel name, e.g. "telegram"
       * @returns {boolean} false when no question with that qid is waiting
       */
      answer(qid, answer, by = 'channel') {
        const q = questions.get(qid)
        if (!q) {
          return false
        }
        k.log.append(
          q.session,
          'notify.answer',
          // the channel is in `via`; the actor is this plugin (a plugin cannot pick any actor)
          { qid, answer: Array.isArray(answer) ? answer.map(String) : String(answer), via: by },
        )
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
      /** An answer names the question and carries text (or a list of choices). */
      validate(p) {
        const many = Array.isArray(p.answer) && p.answer.every((x) => typeof x === 'string')
        if (typeof p.qid !== 'string' || (typeof p.answer !== 'string' && !many)) {
          throw new Error('payload must be {qid: string, answer: string | string[]}')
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

    k.tools.register({
      name: 'ask_user',
      tier: 'READ',
      timeoutMs: 0,
      description:
        'Ask the user a question and wait for the answer (blocking, with a timeout). Use only ' +
        'for genuine clarification; prefer notify for status updates. Give `choices` when the ' +
        'answer is one of a few options (`multi: true` lets the user pick several; ' +
        '`allow_other: false` forbids a free-text answer).',
      parameters: {
        type: 'object',
        required: ['question'],
        properties: {
          question: { type: 'string' },
          choices: { type: 'array', items: { type: 'string' } },
          multi: { type: 'boolean' },
          allow_other: { type: 'boolean' },
          timeout_s: { type: 'integer', minimum: 10, maximum: 86400 },
        },
      },
      /** Log the question, notify, and wait for a `notify.answer` with its qid. */
      async run(args, ctx) {
        const qid = `q-${ctx.callId}`
        const timeout = (args.timeout_s || 600) * 1000
        const choices = args.choices || []
        const question = {
          qid,
          question: args.question,
          choices,
          multi: !!args.multi && choices.length > 0,
          allow_other: args.allow_other ?? true,
        }
        k.log.append(ctx.session, 'notify.question', question)
        questions.set(qid, { session: ctx.session })
        service.send({
          level: 'warn',
          title: 'question from the agent',
          text: args.question,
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
        const a = answer.answer
        return {
          content: Array.isArray(a) ? (a.length ? a.join(', ') : '(none selected)') : a,
          data: { qid, answered: true, answer: a },
        }
      },
    })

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
