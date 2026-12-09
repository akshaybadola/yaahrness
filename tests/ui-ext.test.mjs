/**
 * Phase 1/2 features: edited approval arguments, ask_user multi-choice answers, manual compact and
 * the context breakdown, message provenance (meta), UI contributions (notify renderer,
 * sandbox-files tool card, nested assets), the UI fold's grouping and the diff module.
 *
 * Example:
 *   REPO=$PWD node --test tests/ui-ext.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, until } from './helpers.mjs'
import { fold, msgTime } from '../plugins/ui-web/web/src/events.ts'
import { diffLines, hunks } from '../plugins/sandbox-files/ui/diff.ts'
import * as question from '../plugins/notify/ui/question.ts'

const P = ['fake-llm', 'agent-loop', 'approvals']
/** POST a user message. */
const send = (b, s, body) => b.api('POST', `/agent-loop/sessions/${s}/message`, body)
/** Wait for the run to end. */
const finished = (b, s) =>
  until(
    async () => !(await b.api('GET', `/agent-loop/sessions/${s}/status`)).json.running,
    5000,
    'run to finish',
  )
/** A scripted model step that calls one tool. */
const tc = (id, name, args) => ({ toolCalls: [{ id, name, arguments: JSON.stringify(args) }] })

test('approval with edited args: validated, re-checked by policies, logged, and used', async () => {
  const b = await boot({ plugins: P })
  try {
    const seen = []
    b.kernel.tools.register(
      {
        name: 'act',
        description: 'd',
        tier: 'ACT',
        parameters: {
          type: 'object',
          required: ['cmd'],
          properties: { cmd: { type: 'string' } },
        },
        run: (a) => {
          seen.push(a.cmd)
          return `ran ${a.cmd}`
        },
      },
      'test',
    )
    b.kernel.tools.addPolicy({
      id: 'no-rm',
      check: ({ call }) => (/rm /.test(call.args?.cmd || '') ? { deny: 'no rm' } : undefined),
    })
    const s = newSession(b)
    globalThis.__llm.script.push(tc('c1', 'act', { cmd: 'ls' }), { content: 'ok' })
    await send(b, s, { text: 'go', settings: { tools: 'ask' } })
    await until(() => events(b, s, 'approval_request').length, 3000, 'approval_request')
    // schema violation -> 400, still pending
    const bad = await b.api('POST', '/approvals/c1', {
      session: s,
      granted: true,
      args: { cmd: 3 },
    })
    assert.equal(bad.status, 400)
    const ok = await b.api('POST', '/approvals/c1', {
      session: s,
      granted: true,
      args: { cmd: 'ls -la' },
    })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.edited, true)
    await finished(b, s)
    assert.deepEqual(seen, ['ls -la'])
    assert.deepEqual(events(b, s, 'approval').at(-1).payload.args, { cmd: 'ls -la' })
    assert.equal(events(b, s, 'tool_result').at(-1).payload.content, 'ran ls -la')

    // an edit that a policy denies is refused at run time
    globalThis.__llm.script.push(tc('c2', 'act', { cmd: 'ls' }), { content: 'ok' })
    await send(b, s, { text: 'again', settings: { tools: 'ask' } })
    await until(() => events(b, s, 'approval_request').length === 2, 3000, 'approval_request 2')
    await b.api('POST', '/approvals/c2', { session: s, granted: true, args: { cmd: 'rm -rf /' } })
    await finished(b, s)
    const r = events(b, s, 'tool_result').at(-1).payload
    assert.equal(r.denied, true)
    assert.match(r.content, /no rm/)
    assert.deepEqual(seen, ['ls -la'])
  } finally {
    await b.close()
  }
})

test('ask_user: multi choice answer as a list; renderer contributed with grouping', async () => {
  const b = await boot({ plugins: [...P, 'notify'] })
  try {
    const s = newSession(b)
    globalThis.__llm.script.push(
      tc('q1', 'ask_user', { question: 'Which?', choices: ['a', 'b', 'c'], multi: true }),
      { content: 'thanks' },
    )
    await send(b, s, { text: 'ask me', settings: { tools: 'auto' } })
    const q = await until(() => events(b, s, 'notify.question')[0], 3000, 'question')
    assert.equal(q.payload.multi, true)
    assert.equal(q.payload.allow_other, true)
    const post = (answer) =>
      b.api('POST', `/sessions/${s}/events`, {
        kind: 'notify.answer',
        payload: { qid: q.payload.qid, answer },
      })
    assert.equal((await post([1, 2])).status >= 400, true)
    // an answer in another chat (same qid) does not answer this question
    const other = newSession(b)
    const elsewhere = await b.api('POST', `/sessions/${other}/events`, {
      kind: 'notify.answer',
      payload: { qid: q.payload.qid, answer: ['b'] },
    })
    assert.ok(elsewhere.status < 300)
    await new Promise((r) => setTimeout(r, 100))
    assert.equal(events(b, s, 'tool_result').length, 0, 'still waiting')
    assert.ok((await post(['a', 'c'])).status < 300)
    await finished(b, s)
    const r = events(b, s, 'tool_result').at(-1).payload
    assert.equal(r.content, 'a, c')
    assert.deepEqual(r.data.answer, ['a', 'c'])
    const c = (await b.api('GET', '/contributions?point=ui.renderer')).json.contributions
    const mine = c.find((x) => x.plugin === 'notify')
    assert.deepEqual(mine.data, {
      kind: 'notify.question',
      module: 'question.ts',
      also: ['notify.answer'],
    })
    assert.equal((await b.api('GET', '/assets/notify/question.ts')).status, 200)
  } finally {
    await b.close()
  }
})

test('ask_user: several questions in one form, answered together', async () => {
  const b = await boot({ plugins: [...P, 'notify'] })
  try {
    const s = newSession(b)
    globalThis.__llm.script.push(
      tc('q2', 'ask_user', {
        intro: 'Found two corpora.',
        questions: [
          { id: 'pool', question: 'Which pool?', choices: ['a', 'b', 'c'] },
          { question: 'Stratify on score?', choices: ['yes', 'no'], allow_other: false },
          { question: 'Anything else?', optional: true },
          {
            id: 'obj',
            question: 'Objects?',
            choices: [{ label: 'x', description: 'd' }, 'y'],
            optional: true,
          },
        ],
      }),
      { content: 'thanks' },
    )
    await send(b, s, { text: 'ask me', settings: { tools: 'auto' } })
    const q = await until(() => events(b, s, 'notify.question')[0], 3000, 'question')
    assert.equal(q.payload.intro, 'Found two corpora.')
    assert.deepEqual(
      q.payload.questions.map((x) => x.id),
      ['pool', 'q2', 'q3', 'obj'],
    )
    assert.deepEqual(q.payload.questions[3].choices, ['x', 'y'])
    assert.equal(q.payload.questions[1].allow_other, false)
    const post = (payload) =>
      b.api('POST', `/sessions/${s}/events`, { kind: 'notify.answer', payload })
    assert.ok((await post({ qid: q.payload.qid, answers: { pool: 1 } })).status >= 400)
    assert.ok((await post({ qid: q.payload.qid, answers: { pool: 'b', q2: 'yes' } })).status < 300)
    await finished(b, s)
    const r = events(b, s, 'tool_result').at(-1).payload
    assert.deepEqual(r.data.answers, { pool: 'b', q2: 'yes' })
    assert.equal(
      r.content,
      'pool. Which pool?\n→ b\nq2. Stratify on score?\n→ yes\nq3. Anything else?\n→ (no answer)\nobj. Objects?\n→ (no answer)',
    )
  } finally {
    await b.close()
  }
})

test('compact, context breakdown and message meta', async () => {
  const b = await boot({ plugins: P })
  try {
    const s = newSession(b)
    for (let i = 0; i < 4; i += 1) {
      globalThis.__llm.script.push({ content: `reply ${i}` })
      await send(b, s, {
        text: `msg ${i}`,
        ...(i === 0 ? { meta: [{ cite: 'p1 p.3', page: 3 }] } : {}),
      })
      await finished(b, s)
    }
    assert.deepEqual(events(b, s, 'user')[0].payload.meta, [{ cite: 'p1 p.3', page: 3 }])
    // meta is provenance only: the model never sees it
    assert.ok(!JSON.stringify(globalThis.__llm.requests[0].messages).includes('p1 p.3'))
    const ctx = (await b.api('GET', `/agent-loop/sessions/${s}/context`)).json
    assert.ok(ctx.history > 0)
    assert.equal(ctx.messages >= 8, true)
    globalThis.__llm.script.push({ content: 'SUMMARY TEXT' })
    const r = await b.api('POST', `/agent-loop/sessions/${s}/compact`, { keep: 2 })
    assert.equal(r.status, 200)
    assert.ok(r.json.upto > 0)
    const sum = events(b, s, 'summary').at(-1).payload
    assert.equal(sum.text, 'SUMMARY TEXT')
    assert.equal(sum.manual, true)
    const after = (await b.api('GET', `/agent-loop/sessions/${s}/context`)).json
    assert.ok(after.messages < ctx.messages)
    assert.equal(after.summarizedUpto, r.json.upto)
  } finally {
    await b.close()
  }
})

test('sandbox-files contributes its diff module to tool cards; assets serve one subdirectory', async () => {
  const b = await boot({ plugins: ['sandbox-fake', 'sandbox-files'] })
  try {
    const c = (await b.api('GET', '/contributions?point=ui.toolcard')).json.contributions
    assert.ok(c.some((x) => x.plugin === 'sandbox-files' && x.data.tools.includes('fs_edit')))
    assert.equal((await b.api('GET', '/assets/sandbox-files/diff.ts')).status, 200)
    // nested asset: put a file in a subdirectory of the plugin's ui/ dir
    const dir = path.join(b.kernel.assetDirs.get('sandbox-files'), 'vendor-test')
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'x.mjs'), 'export const x = 1')
    try {
      const get = async (p) => (await b.api('GET', `/assets/sandbox-files/${p}`)).status
      assert.equal(await get('vendor-test/x.mjs'), 200)
      assert.ok((await get('..%2F..%2Fx/x.mjs')) >= 400)
      assert.ok((await get('../x.mjs')) >= 400)
      assert.ok((await get('vendor-test/x.sh')) >= 400)
      // TypeScript ui modules are served type-stripped, as JavaScript
      const ts = 'import type { A } from "./a.ts"\nexport const y: number = 2\n'
      fs.writeFileSync(path.join(dir, 'y.ts'), ts)
      const r = await b.api('GET', '/assets/sandbox-files/vendor-test/y.ts')
      assert.equal(r.status, 200)
      assert.match(r.headers.get('content-type'), /^text\/javascript/)
      assert.equal(r.text.split('\n').length, ts.split('\n').length) // line numbers kept
      assert.doesNotMatch(r.text, /: number|import type/)
      const mod = await import(`data:text/javascript,${encodeURIComponent(r.text)}`)
      assert.equal(mod.y, 2)
      // edits are picked up; non-erasable syntax is a readable 500; declaration files are not served
      fs.writeFileSync(path.join(dir, 'y.ts'), 'export const y: string = "three, changed"\n')
      assert.match((await b.api('GET', '/assets/sandbox-files/vendor-test/y.ts')).text, /changed/)
      fs.writeFileSync(path.join(dir, 'e.ts'), 'export enum E { a }\n')
      const bad = await b.api('GET', '/assets/sandbox-files/vendor-test/e.ts')
      assert.equal(bad.status, 500)
      assert.match(bad.text, /enum/)
      fs.writeFileSync(path.join(dir, 'z.d.ts'), 'export type Z = 1\n')
      assert.equal(await get('vendor-test/z.d.ts'), 404)
    } finally {
      fs.rmSync(dir, { recursive: true })
    }
  } finally {
    await b.close()
  }
})

test('fold: plugin blocks group related events by foldKey; tool cards collect call events', () => {
  const ext = {
    renderers: { 'notify.question': { mod: question } },
    attach: { 'notify.answer': question },
  }
  const ev = [
    { seq: 1, kind: 'tool_call', payload: { call_id: 'c1', name: 'fs_edit', args: { path: 'a' } } },
    { seq: 2, kind: 'sandbox-files.change', payload: { call_id: 'c1', path: 'a' } },
    { seq: 3, kind: 'approval', payload: { call_id: 'c1', granted: true, args: { path: 'b' } } },
    { seq: 4, kind: 'notify.question', payload: { qid: 'q1', question: 'x', choices: [] } },
    { seq: 5, kind: 'notify', payload: { title: 'q', data: { qid: 'q1' } } },
    { seq: 6, kind: 'notify.answer', payload: { qid: 'q1', answer: 'yes' } },
    { seq: 7, kind: 'notify.answer', payload: { qid: 'nope', answer: 'lost' } },
  ]
  const out = fold(ev, {}, ext)
  const tool = out.find((m) => m.role === 'tool')
  assert.equal(tool.related.length, 1)
  assert.equal(tool.edited, true)
  assert.deepEqual(tool.args, { path: 'b' })
  const q = out.find((m) => m.role === 'plugin')
  assert.deepEqual(
    q.related.map((e) => e.seq),
    [6],
  )
  assert.ok(!out.some((m) => m.role === 'banner'), 'the question replaces its notify banner')
  // plain Set still works (no grouping)
  assert.equal(
    fold(ev, {}, new Set(['notify.question'])).filter((m) => m.role === 'plugin').length,
    1,
  )
})

test('diff module: line diff and hunks', () => {
  const a = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']
  const b = ['1', '2', '3', 'X', '5', '6', '7', '8', '9', '10', '11']
  const ops = diffLines(a, b)
  assert.deepEqual(
    ops.filter(([o]) => o !== ' '),
    [
      ['-', '4'],
      ['+', 'X'],
      ['+', '11'],
    ],
  )
  // changes 6 lines apart share a hunk (context 3 on each side)
  assert.deepEqual(
    hunks(ops).map((h) => h.header),
    ['@@ -1,10 +1,11 @@'],
  )
  const far = diffLines(
    Array.from({ length: 30 }, (_, i) => `${i}`),
    Array.from({ length: 30 }, (_, i) => (i === 2 || i === 25 ? `x${i}` : `${i}`)),
  )
  assert.deepEqual(
    hunks(far).map((h) => h.header),
    ['@@ -1,6 +1,6 @@', '@@ -23,7 +23,7 @@'],
  )
  assert.deepEqual(diffLines([], ['a']), [['+', 'a']])
})

test('message timestamps: fold keeps ts; msgTime picks the format by age', () => {
  const out = fold([
    { seq: 1, ts: 100, kind: 'user', payload: { text: 'hi' } },
    { seq: 2, ts: 101, kind: 'assistant', payload: { text: 'yo' } },
  ])
  assert.deepEqual(
    out.map((m) => m.ts),
    [100, 101],
  )
  const now = new Date(2026, 11, 8, 15, 0)
  const at = (...a) => new Date(...a).getTime() / 1000
  assert.equal(msgTime(0, now), '')
  assert.match(msgTime(at(2026, 11, 8, 9, 5), now), /^09.05$/)
  assert.match(msgTime(at(2026, 11, 6, 9, 5), now), /\S+ 09.05$/)
  assert.match(msgTime(at(2026, 10, 3, 9, 5), now), /3.*09.05$/)
  assert.match(msgTime(at(2025, 10, 3, 9, 5), now), /2025/)
})
