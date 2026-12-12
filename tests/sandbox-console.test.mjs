/**
 * sandbox-console: the cwd/env wrapper against real bash, the provider contract with fakes,
 * agent isolation, terminal transport (POST ordering, a 1 MB paste, the flood cap, SSE reconnect),
 * the audit trail, /sh, the trainer config guard and the node-pty-missing fallback. The plugin runs
 * in-process and in a plugin host (`host:console`, `plugins.runtime` in the config file).
 *
 * Example:
 *   REPO=$PWD node --test tests/sandbox-console.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, until, tmp, wait } from './helpers.mjs'
import { buildScript, parseResult, marker } from '../plugins/sandbox-console/wrapper.ts'
import {
  Term,
  RateCap,
  Ring,
  InputOrder,
  stripAnsi,
  altAfter,
} from '../plugins/sandbox-console/term.ts'
import { chooseMethod, toolCall, toolsConfig } from '../plugins/sandbox-console/providers.ts'
import { checkConfig, consoleDecision, PRIVATE_TOOLS } from '../plugins/sandbox-console/index.ts'
import { createEngine, configFrom, ptyArgs } from '../plugins/sandbox-podman/engine.ts'

// ---------------------------------------------------------------- the wrapper against real bash

/** One wrapped command in a real bash, like the exec console does it. */
function runWrapped(dir, cmd, st, baseline) {
  const nonce = 'n' + Math.random().toString(36).slice(2, 12)
  const r = spawnSync('bash', ['-c', buildScript(cmd, st, nonce)], {
    cwd: dir,
    env: { PATH: process.env.PATH, HOME: dir, BASELINE_VAR: 'base', LANG: 'C.UTF-8' },
    encoding: 'utf8',
  })
  return { exit: r.status, stderr: r.stderr, ...parseResult(r.stdout, nonce, baseline, st) }
}

test('wrapper: cwd and env carry over between commands (table)', () => {
  const dir = fs.realpathSync(tmp('sbcw-'))
  fs.mkdirSync(path.join(dir, 'sub dir'))
  const probe = runWrapped(dir, ':', {}, {})
  assert.equal(probe.stateLost, false)
  const baseline = probe.vars
  assert.equal(baseline.BASELINE_VAR, 'base')
  let st = { cwd: probe.state.cwd, env: {}, unset: [] }
  const rows = [
    // [command, check(result)]
    [
      'cd \'sub dir\' && export A="it\'s \\"q\\" $"',
      (r) => assert.equal(r.state.cwd, path.join(dir, 'sub dir')),
    ],
    ['pwd; echo "$A"', (r) => assert.equal(r.stdout, `${path.join(dir, 'sub dir')}\nit's "q" $\n`)],
    [
      'export ML="a\nb"; unset BASELINE_VAR',
      (r) => assert.deepEqual(r.state.unset, ['BASELINE_VAR']),
    ],
    ['printf "%s|" "$ML" "${BASELINE_VAR-gone}"', (r) => assert.equal(r.stdout, 'a\nb|gone|')],
    ['exit 7', (r) => (assert.equal(r.exit, 7), assert.equal(r.stateLost, false))],
    ['false', (r) => assert.equal(r.exit, 1)],
    ['cat <<EOF\nline1\nEOF\n# a comment', (r) => assert.equal(r.stdout, 'line1\n')],
    ['echo no newline at end\\', (r) => assert.match(r.stdout, /no newline at end/)],
    ['if then', (r) => (assert.equal(r.exit, 2), assert.equal(r.stateLost, false))],
    [`echo "${'\\n'}${marker('forged')}"; echo x`, (r) => assert.match(r.stdout, /forged/)],
    ['printf "no-eol"', (r) => assert.equal(r.stdout, 'no-eol')],
    [
      'cd /; trap - EXIT',
      (r) => (
        assert.equal(r.stateLost, true),
        assert.equal(r.state.cwd, path.join(dir, 'sub dir'))
      ),
    ],
  ]
  for (const [cmd, check] of rows) {
    const r = runWrapped(dir, cmd, st, baseline)
    check(r)
    st = r.state
  }
  // the cwd vanished: a note on stderr, the command still runs
  fs.rmSync(path.join(dir, 'sub dir'), { recursive: true })
  const r = runWrapped(dir, 'echo ok', st, baseline)
  assert.equal(r.stdout, 'ok\n')
  assert.match(r.stderr, /is gone, staying in/)
  assert.equal(r.state.cwd, dir)
  assert.throws(() => buildScript('ls', {}, 'bad nonce!'), /nonce/)
  fs.rmSync(dir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- providers and config

test('provider contract: method choice with fake services', async () => {
  const cfg = (provider) => ({ provider })
  const ptySvc = { capabilities: () => ({ console: 'pty' }), pty: async () => ({}) }
  const execSvc = { capabilities: () => ({ console: 'exec' }) }
  const noCaps = {}
  assert.equal(await chooseMethod(cfg('auto'), ptySvc), 'pty')
  assert.equal(await chooseMethod(cfg('auto'), execSvc), 'exec')
  assert.equal(await chooseMethod(cfg('auto'), noCaps), 'exec')
  assert.equal(await chooseMethod(cfg('exec'), ptySvc), 'exec')
  assert.equal(await chooseMethod(cfg('tools'), null), 'tools')
  // async capabilities (a service across the plugin pipe)
  assert.equal(
    await chooseMethod(cfg('auto'), { ...ptySvc, capabilities: async () => ({ console: 'pty' }) }),
    'pty',
  )
  // console 'pty' without a pty function is not a terminal
  assert.equal(
    await chooseMethod(cfg('auto'), { capabilities: () => ({ console: 'pty' }) }),
    'exec',
  )
  await assert.rejects(chooseMethod(cfg('pty'), execSvc), /pty:install/)
  await assert.rejects(chooseMethod(cfg('auto'), null), /no "sandbox" service/)
})

const TRAINER_TOOLS = {
  exec: 'trainer_sandbox_exec',
  list: 'trainer_sandbox_list',
  open: 'trainer_sandbox_open',
  close: 'trainer_sandbox_close',
  clean: 'trainer_sandbox_clean',
  target: 'workspace',
  extras: ['vm', 'gpu', 'timeout'],
}

test('tool-backed provider (trainer): calls built from config', () => {
  const t = toolsConfig(TRAINER_TOOLS)
  const ws = '0123456789ab'
  assert.deepEqual(
    toolCall('exec', { target: ws, cmd: 'ls', extras: { vm: 'a', gpu: true, timeout: 30 } }, t),
    {
      tool: 'trainer_sandbox_exec',
      args: { vm: 'a', gpu: true, timeout: 30, workspace: ws, cmd: 'ls' },
    },
  )
  assert.deepEqual(toolCall('clean', { target: ws, extras: { vm: 'a', gpu: true } }, t), {
    tool: 'trainer_sandbox_clean',
    args: { vm: 'a', sandbox_id: ws },
  })
  assert.deepEqual(toolCall('open', { args: { ref: 'main', evil: 1 }, extras: { vm: 'a' } }, t), {
    tool: 'trainer_sandbox_open',
    args: { vm: 'a', ref: 'main' },
  })
  assert.deepEqual(toolCall('list', { extras: { vm: 'b', timeout: 9 } }, t).args, { vm: 'b' })
  assert.deepEqual(toolCall('close', { target: ws }, t).args, { workspace: ws })
  assert.throws(() => toolCall('exec', { target: '../x', cmd: 'ls' }, t), /workspace required/)
  assert.throws(() => toolCall('exec', { target: ws, cmd: ' ' }, t), /empty command/)
  assert.throws(
    () => toolCall('exec', { target: ws, cmd: 'ls', extras: { vm: { x: 1 } } }, t),
    /invalid vm/,
  )
  assert.throws(() => toolsConfig({}), /tools.exec/)
  assert.throws(() => toolsConfig({ exec: 'x', extras: ['a b'] }), /extras/)
  assert.throws(
    () => toolCall('clean', { target: ws }, toolsConfig({ exec: 'x' })),
    /no clean tool/,
  )
})

test('config guard: trainer-only keys point to trainer-console', () => {
  assert.throws(
    () => checkConfig({ vm: 'spare' }),
    /vm is a trainer console setting.*renamed trainer-console/s,
  )
  assert.throws(() => checkConfig({ timeoutS: 900, vm: '' }), /vm, timeoutS are/)
  assert.throws(() => checkConfig({ provider: 'ssh' }), /unknown provider/)
  assert.throws(() => checkConfig({ provider: 'tools' }), /tools.exec/)
  assert.equal(
    checkConfig({ provider: 'tools', tools: TRAINER_TOOLS }).tools.cleanArg,
    'sandbox_id',
  )
  assert.equal(checkConfig({}).provider, 'auto')
})

test('policy: console tools only in the console session; /sh only by call id', () => {
  const o = {
    consoleSession: 'c',
    cfg: { autoAllow: true },
    consoleTools: new Set([...PRIVATE_TOOLS, 'trainer_sandbox_exec']),
    shCalls: new Map([['sh-1', 'chat']]),
  }
  const d = (session, name, id = 'x') => consoleDecision({ session, call: { id, name } }, o)
  assert.ok(d('c', 'sandbox_console_open').allow)
  assert.ok(d('chat', 'sandbox_console_open').deny)
  assert.ok(d('c', 'trainer_sandbox_exec').allow)
  assert.equal(d('chat', 'trainer_sandbox_exec'), undefined)
  assert.ok(d('chat', 'bash', 'sh-1').allow)
  assert.equal(d('other', 'bash', 'sh-1'), undefined)
  assert.equal(d('chat', 'bash', 'agent-call'), undefined)
  assert.equal(
    consoleDecision(
      { session: 'c', call: { name: 'sandbox_console_exec' } },
      { ...o, cfg: { autoAllow: false } },
    ),
    undefined,
  )
})

// ---------------------------------------------------------------- terminal pieces

test('terminal: input order, rate cap, ring buffer, alt screen, escape stripping', () => {
  let now = 0
  const o = new InputOrder(2000, () => now)
  assert.deepEqual(o.accept(2, 'b'), [])
  assert.deepEqual(o.accept(1, 'a'), ['a', 'b'])
  assert.deepEqual(o.accept(1, 'a'), [], 'duplicate dropped')
  assert.deepEqual(o.accept(4, 'd'), [], 'gap held')
  now = 2500
  assert.deepEqual(o.accept(5, 'e'), ['d', 'e'], 'gap skipped after gapMs')

  const cap = new RateCap(1000, () => now)
  assert.equal(cap.take(600), 600)
  assert.equal(cap.take(600), 400)
  now += 500
  assert.equal(cap.take(1000), 500)

  const ring = new Ring(10)
  for (let i = 1; i <= 5; i++) {
    ring.push({ seq: i, data: 'abcd' })
  }
  assert.deepEqual(
    ring.after(4).chunks.map((c) => c.seq),
    [5],
  )
  assert.equal(ring.after(4).reset, false)
  assert.equal(ring.after(1).reset, true, 'older chunks gone: the client resets')

  assert.equal(stripAnsi('\x1b[1;32mok\x1b[0m\r\n\x1b]0;title\x07x\x07'), 'ok\nx')
  assert.equal(altAfter('\x1b[?1049h', false), true)
  assert.equal(altAfter('\x1b[?1049h..\x1b[?1049l', false), false)
})

/** A fake pty handle for Term unit tests. */
function fakeHandle() {
  const h = { writes: [], data: null, exit: null, killed: 0 }
  h.write = async (d) => {
    await wait(Math.random() * 3)
    h.writes.push(d)
  }
  h.resize = async () => {}
  h.kill = async () => {
    h.killed += 1
    h.exit?.(null)
  }
  h.onData = (fn) => (h.data = fn)
  h.onExit = (fn) => (h.exit = fn)
  return h
}

test('terminal: concurrent POSTs, a 1 MB paste and a flood stay ordered and capped', async () => {
  const h = fakeHandle()
  const emitted = []
  const logged = []
  const t = new Term({
    id: 't1',
    target: 's',
    handle: h,
    cfg: { outputRate: 100_000, flushMs: 5, logEveryMs: 50 },
    emit: (type, d) => emitted.push({ type, ...d }),
    log: (kind, p) => logged.push({ kind, ...p }),
  })
  // 1 MB paste in 64 KB chunks, sent out of order and concurrently
  const paste = Array.from({ length: 1 << 20 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(
    '',
  )
  const chunks = []
  for (let i = 0; i < paste.length; i += 65536) {
    chunks.push(paste.slice(i, i + 65536))
  }
  const order = chunks.map((c, i) => [i + 1, c]).reverse()
  await Promise.all(order.map(([seq, c]) => t.input(seq, c)))
  assert.equal(h.writes.join(''), paste, 'paste arrives intact and in order')
  // flood: 2 MB at once against a 100 KB/s cap
  h.data('y\n'.repeat(1 << 20))
  await wait(30)
  const sent = emitted.filter((e) => e.type === 'sandbox-console.data')
  const total = sent.reduce((n, e) => n + e.data.length, 0)
  assert.ok(total < 110_000 + 200, `capped (${total})`)
  assert.match(sent.at(-1).data, /bytes of output dropped/)
  assert.deepEqual(
    sent.map((e) => e.seq),
    sent.map((_, i) => i + 1),
  )
  // logs: input batched (capped text, full byte count), output with the drop count
  await wait(80)
  const inLog = logged.filter((l) => l.kind === 'console_input')
  assert.equal(
    inLog.reduce((n, l) => n + l.bytes, 0),
    paste.length,
  )
  assert.ok(inLog.every((l) => l.text.length <= 4000))
  const outLog = logged.filter((l) => l.kind === 'console_output')
  assert.ok(outLog.some((l) => l.dropped > 0))
  // alt screen: marked, its text not logged
  h.data('\x1b[?1049hTOPSECRET\x1b[?1049l')
  await wait(80)
  const alt = logged.filter((l) => l.kind === 'console_output').at(-1)
  assert.equal(alt.alt_screen, true)
  assert.doesNotMatch(alt.text, /TOPSECRET/)
  await t.kill()
  assert.equal(h.killed, 1)
  assert.ok(logged.some((l) => l.kind === 'console_output' && 'exit' in l))
  await assert.rejects(t.input(99, 'x'), /exited/)
})

// ---------------------------------------------------------------- in a kernel

/** Read SSE events of a session into an array; returns {events, close}. */
function sse(b, session) {
  const ac = new AbortController()
  const got = []
  const done = (async () => {
    const r = await b.fetch(`${b.base}/sessions/${session}/stream?since=9007199254740991`, {
      headers: { 'x-harness-token': b.kernel.token },
      signal: ac.signal,
    })
    const dec = new TextDecoder()
    let buf = ''
    for await (const chunk of r.body) {
      buf += dec.decode(chunk, { stream: true })
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const ev = /^event: (.*)$/m.exec(block)?.[1]
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (ev === 'ephemeral' && data) {
          got.push(JSON.parse(data))
        }
      }
    }
  })().catch(() => {})
  return { events: got, close: () => (ac.abort(), done) }
}

const P = '/sandbox-console'

for (const mode of ['inproc', 'host:console']) {
  test(`sandbox-console (${mode}): isolation, exec console, terminal, audit, /sh`, async () => {
    const b = await boot({
      plugins: ['sandbox-local', 'code-exec', 'sandbox-console'],
      config: {
        plugins: {
          runtime: { 'sandbox-console': mode },
          config: { 'sandbox-console': { outputRate: 50_000 } },
          // outside the kernel process, auto-allow needs the operator's grant
          grants: {
            'sandbox-console': { approvals: { grant: ['sandbox_console_*', 'bash'] } },
          },
        },
      },
    })
    try {
      const e = b.kernel.plugins.get('sandbox-console')
      assert.equal(e.status, 'loaded', e.error)
      const chat = newSession(b, 'chat')
      const sbx = b.kernel.services.get('sandbox')
      const ptyLog = (sbx.impl ?? sbx).ptyLog

      // ---- isolation: in no tool list, refused to the agent, the scheduler and impostors
      const names = b.kernel.tools.list().map((t) => t.name)
      assert.ok(!names.some((n) => n.startsWith('sandbox_console_')), names.join(','))
      assert.ok(b.kernel.tools.list({ all: true }).some((t) => t.name === 'sandbox_console_open'))
      for (const opts of [
        {},
        { actor: 'agent', caller: 'agent-loop' },
        { actor: 'scheduler', caller: 'scheduler' },
        { actor: 'sandbox-console', caller: 'evil' },
      ]) {
        const r = await b.kernel.tools.dispatch(
          chat,
          {
            id: 'a' + Math.random(),
            name: 'sandbox_console_open',
            args: { target: chat, mode: 'exec' },
          },
          opts,
        )
        assert.equal(r.denied, true, JSON.stringify(opts))
      }

      const info = (await b.api('GET', `${P}/info`)).json
      assert.equal(info.method, 'pty')
      const cs = info.session
      assert.notEqual(cs, chat)
      // the console's chat list has the chat, not the console session
      const targets = (await b.api('GET', `${P}/targets`)).json.result.map((x) => x.id)
      assert.ok(targets.includes(chat) && !targets.includes(cs))

      // ---- exec console: one dispatched open, one tool_call per command, cwd/env kept
      const o = (await b.api('POST', `${P}/open?target=${chat}`, { target: chat, mode: 'exec' }))
        .json
      assert.equal(o.ok, true, o.error)
      const term = o.result.term
      const ex = async (cmd) => (await b.api('POST', `${P}/exec`, { term, cmd })).json
      assert.equal((await ex('mkdir -p d && cd d && export GREETING=hi')).result.exit_code, 0)
      const r2 = (await ex('echo "$GREETING from $(basename "$PWD")"')).result
      assert.equal(r2.stdout, 'hi from d\n')
      assert.match(r2.cwd, /\/d$/)
      assert.equal((await ex('exit 3')).result.exit_code, 3)
      const calls = events(b, cs, 'tool_call')
      assert.equal(calls.filter((c) => c.payload.name === 'sandbox_console_open').length, 1)
      assert.equal(calls.filter((c) => c.payload.name === 'sandbox_console_exec').length, 3)
      const hist = (await b.api('GET', `${P}/history`)).json.history
      assert.deepEqual(hist.map((h) => h.cmd).slice(-1), ['exit 3'])
      // Cancel: reset stops the running command
      const slow = b.api('POST', `${P}/exec`, { term, cmd: 'sleep 30; echo late' })
      await wait(300)
      assert.equal((await b.api('POST', `${P}/cancel`, { term })).json.ok, true)
      const sr = (await slow).json.result
      assert.notEqual(sr.exit_code, 0)
      assert.doesNotMatch(sr.stdout, /late/)

      // ---- terminal over SSE + POST
      const stream = sse(b, cs)
      await wait(100)
      const op = (
        await b.api('POST', `${P}/open?target=${chat}`, {
          target: chat,
          mode: 'pty',
          cols: 100,
          rows: 30,
        })
      ).json
      assert.equal(op.ok, true, op.error)
      const t = op.result.term
      assert.deepEqual(ptyLog.opened.at(-1), {
        session: chat,
        argv: ['bash', '-l'],
        cols: 100,
        rows: 30,
      })
      const input = (seq, data) => b.api('POST', `${P}/terms/${t}/input`, { seq, data })
      // out of order: 2 before 1
      const p2 = input(2, 'b')
      await wait(20)
      await input(1, 'a')
      await p2
      await input(3, '\r')
      const dataOf = () =>
        stream.events
          .filter((e) => e.type === 'sandbox-console.data' && e.data.term === t)
          .map((e) => e.data)
      await until(
        () =>
          dataOf()
            .map((d) => d.data)
            .join('')
            .includes('ab\r'),
        3000,
        'echo over SSE',
      )
      assert.equal(ptyLog.writes.join('').slice(-3), 'ab\r')
      // 1 MB paste in 64 KB chunks
      const paste = 'x'.repeat(1 << 20)
      const before = ptyLog.writes.join('').length
      let seq = 4
      for (let i = 0; i < paste.length; i += 65536) {
        assert.equal((await input(seq++, paste.slice(i, i + 65536))).json.ok, true)
      }
      assert.equal(ptyLog.writes.join('').length - before, paste.length)
      await input(seq++, '\r') // end the pasted "line" for the scripted terminal
      // resize
      assert.equal(
        (await b.api('POST', `${P}/terms/${t}/resize`, { cols: 120, rows: 40 })).json.ok,
        true,
      )
      assert.deepEqual(ptyLog.resizes.at(-1), [120, 40])
      // SSE reconnect: drop the stream, produce output, catch up with tail (after the echoed
      // paste the rate cap needs a second to refill)
      await wait(1100)
      await stream.close()
      const seqBefore = Math.max(0, ...dataOf().map((d) => d.seq))
      await input(seq++, 'alt\r')
      await wait(200)
      const tail = (await b.api('GET', `${P}/terms/${t}/tail?after=${seqBefore}`)).json
      assert.equal(tail.ok, true)
      assert.match(tail.chunks.map((c) => c.data).join(''), /back/)
      assert.ok(tail.chunks.every((c) => c.seq > seqBefore))
      // flood: capped, with a marker
      const s2 = sse(b, cs)
      await wait(100)
      await input(seq++, 'flood 600000\r')
      await wait(1200)
      const flood = s2.events
        .filter((e) => e.type === 'sandbox-console.data')
        .map((e) => e.data.data)
        .join('')
      assert.ok(flood.length < 200_000, `rate-capped: ${flood.length}`)
      assert.match(flood, /bytes of output dropped/)
      // close: exit logged, nothing left running
      assert.equal((await b.api('POST', `${P}/close`, { term: t })).json.ok, true)
      await until(
        () => s2.events.some((e) => e.type === 'sandbox-console.exit' && e.data.term === t),
        3000,
        'exit event',
      )
      await s2.close()
      assert.equal(ptyLog.open, 0)
      if (mode !== 'inproc') {
        assert.equal(b.kernel.remoteProcs?.size ?? 0, 0, 'no terminal left in the kernel')
      }
      await until(
        () => events(b, cs, 'console_output').some((x) => 'exit' in x.payload),
        3000,
        'exit logged',
      )
      const outs = events(b, cs, 'console_output').map((x) => x.payload)
      assert.ok(
        outs.some((x) => x.alt_screen),
        'alt screen marked',
      )
      assert.ok(!outs.some((x) => /secret/.test(x.text || '')), 'alt-screen text not logged')
      assert.ok(
        outs.some((x) => x.dropped > 0),
        'drops logged',
      )
      assert.ok(
        outs.every((x) => !/\x1b/.test(x.text || '')),
        'escape codes stripped',
      )
      const ins = events(b, cs, 'console_input').map((x) => x.payload)
      assert.ok(ins.reduce((n, x) => n + x.bytes, 0) >= paste.length)
      // the agent's chat got none of the console traffic
      assert.equal(events(b, chat, 'console_input').length, 0)

      // ---- /sh: the bash tool in the chat's sandbox, logged in the chat
      const sh = (
        await b.api('POST', `${P}/sh?session=${chat}`, { session: chat, cmd: 'echo from-sh' })
      ).json
      assert.equal(sh.ok, true, sh.error)
      assert.match(JSON.stringify(sh.result), /from-sh/)
      const bashCalls = events(b, chat, 'tool_call').filter((c) => c.payload.name === 'bash')
      assert.equal(bashCalls.length, 1)
      assert.equal(
        (await b.api('POST', `${P}/sh?session=${cs}`, { session: cs, cmd: 'id' })).status,
        400,
        'not into the console session',
      )
      // an open terminal is killed when the kernel stops
      await b.api('POST', `${P}/open?target=${chat}`, { target: chat, mode: 'pty' })
      assert.equal(ptyLog.open, 1)
      await b.close()
      assert.equal(ptyLog.open, 0, 'killed on stop')
    } catch (err) {
      await b.close().catch(() => {})
      throw err
    }
  })
}

test('sandbox-console: refuses trainer config, falls back to exec without pty', async () => {
  let b = await boot({
    plugins: ['sandbox-local', 'sandbox-console'],
    config: { plugins: { config: { 'sandbox-console': { vm: 'spare', timeoutS: 9 } } } },
  })
  try {
    const e = b.kernel.plugins.get('sandbox-console')
    assert.equal(e.status, 'failed')
    assert.match(e.error, /renamed trainer-console/)
  } finally {
    await b.close()
  }
  b = await boot({
    plugins: ['sandbox-local', 'sandbox-console'],
    config: { plugins: { config: { 'sandbox-local': { noPty: true } } } },
  })
  try {
    const info = (await b.api('GET', `${P}/info`)).json
    assert.equal(info.method, 'exec')
    const chat = newSession(b)
    const r = (await b.api('POST', `${P}/open?target=${chat}`, { target: chat, mode: 'pty' })).json
    assert.equal(r.ok, false)
    assert.match(r.error, /no terminals/)
    assert.equal(
      (await b.api('POST', `${P}/open?target=${chat}`, { target: chat })).json.result.mode,
      'exec',
    )
  } finally {
    await b.close()
  }
})

test('sandbox-console: reuses only a console session it created itself', async () => {
  const home = tmp('sbc-own-')
  let b = await boot({ plugins: ['sandbox-local', 'sandbox-console'], home })
  let chat
  try {
    chat = newSession(b) // a user's chat
  } finally {
    await b.close()
  }
  // a stale or edited state.json naming that chat: it must not become the console session
  // (the policy auto-allows console tools there)
  const dir = path.join(home, 'plugins', 'sandbox-console')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ session: chat, execTerms: {} }))
  b = await boot({ plugins: ['sandbox-local', 'sandbox-console'], home })
  try {
    const own = (await b.api('GET', `${P}/info`)).json.session
    assert.notEqual(own, chat)
    assert.equal(b.kernel.store.open(own).header.actor, 'sandbox-console')
    assert.equal((await b.api('GET', `${P}/info`)).json.session, own, 'its own one is reused')
  } finally {
    await b.close()
  }
})

test('sandbox-console: tool-backed provider against a fake trainer', async () => {
  const home = tmp()
  const dir = path.join(home, 'fakeplugins', 'fake-trainer')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      id: 'fake-trainer',
      version: '1.0.0',
      runtime: 'node',
      entry: 'index.js',
      default: false,
      capabilities: { tools: { register: ['trainer_sandbox_*'] } },
    }),
  )
  fs.writeFileSync(
    path.join(dir, 'index.js'),
    `export default { setup(k) {
      const calls = globalThis.__fakeTrainer = []
      const tool = (name, tier, run) => k.tools.register({ name, tier, parameters: { type: 'object' }, run: async (a) => { calls.push([name, a]); return JSON.stringify(run(a)) } })
      tool('trainer_sandbox_exec', 'ACT', (a) => ({ exit_code: 0, stdout: 'ran ' + a.cmd + '\\n', cwd: '/w' }))
      tool('trainer_sandbox_list', 'READ', () => ({ workspaces: [{ id: '0123456789ab', label: 'main' }] }))
      tool('trainer_sandbox_open', 'ACT', () => ({ workspace: 'ba9876543210' }))
      tool('trainer_sandbox_close', 'ACT', () => ({ ok: true }))
      tool('trainer_sandbox_clean', 'ACT', () => ({ ok: true }))
    } }`,
  )
  const b = await boot({
    home,
    pluginDirs: [path.join(home, 'fakeplugins')],
    plugins: ['fake-trainer', 'sandbox-console'],
    config: {
      plugins: {
        trusted: [
          path.join(home, 'fakeplugins'),
          path.join(process.env.REPO || process.cwd(), 'plugins'),
        ],
        config: { 'sandbox-console': { provider: 'tools', tools: TRAINER_TOOLS } },
      },
    },
  })
  try {
    const e = b.kernel.plugins.get('sandbox-console')
    assert.equal(e.status, 'loaded', e.error)
    const info = (await b.api('GET', `${P}/info`)).json
    assert.equal(info.method, 'tools')
    assert.deepEqual(info.extras, ['vm', 'gpu', 'timeout'])
    const ws = (await b.api('GET', `${P}/targets?vm=a`)).json
    assert.equal(ws.result.workspaces[0].id, '0123456789ab')
    const r = (
      await b.api('POST', `${P}/exec`, {
        target: '0123456789ab',
        cmd: 'nvidia-smi',
        extras: { vm: 'a', gpu: true },
      })
    ).json
    assert.equal(r.ok, true, r.error)
    assert.equal(r.result.stdout, 'ran nvidia-smi\n')
    assert.equal(
      (await b.api('POST', `${P}/cancel`, { target: '0123456789ab', extras: { vm: 'a' } })).json.ok,
      true,
    )
    const calls = globalThis.__fakeTrainer
    assert.deepEqual(calls.find((c) => c[0] === 'trainer_sandbox_exec')[1], {
      vm: 'a',
      gpu: true,
      workspace: '0123456789ab',
      cmd: 'nvidia-smi',
    })
    assert.deepEqual(calls.find((c) => c[0] === 'trainer_sandbox_clean')[1], {
      vm: 'a',
      sandbox_id: '0123456789ab',
    })
    // the trainer tools stay agent-visible (they are the trainer's), but the console's grants and
    // allow apply only in the console session
    const chat = newSession(b)
    const d = consoleDecision(
      { session: chat, call: { id: 'x', name: 'trainer_sandbox_exec' } },
      {
        consoleSession: info.session,
        cfg: { autoAllow: true },
        consoleTools: new Set(['trainer_sandbox_exec']),
        shCalls: new Map(),
      },
    )
    assert.equal(d, undefined)
    assert.equal(events(b, chat, 'approval').length, 0)
  } finally {
    await b.close()
  }
})

// ---------------------------------------------------------------- sandbox-podman pty

test('sandbox-podman: node-pty missing -> console exec; present -> podman exec -it with TERM', async () => {
  const cfg = configFrom({ SANDBOX_PODMAN: 'false' }, { baseDir: tmp() })
  const none = createEngine(cfg, {
    loadPty: async () => {
      throw new Error("Cannot find module 'node-pty'")
    },
  })
  await none.ptyReady
  assert.equal(none.capabilities().console, 'exec')
  await assert.rejects(none.pty('s1', {}), (e) => e.code === 'ENOPTY')
  await none.stop()
  const off = createEngine(
    { ...cfg, pty: false },
    { loadPty: async () => assert.fail('SANDBOX_PTY=0 must not load node-pty') },
  )
  await off.ptyReady
  assert.equal(off.capabilities().console, 'exec')
  await off.stop()
  const yes = createEngine(cfg, { loadPty: async () => ({ default: { spawn: () => ({}) } }) })
  await yes.ptyReady
  assert.equal(yes.capabilities().console, 'pty')
  await yes.stop()
  const args = ptyArgs(cfg, 'chatsbx-x', {
    argv: ['bash', '-l'],
    env: { A: '1' },
    workdir: '/work',
    pidFile: '/tmp/.p',
  })
  assert.deepEqual(args.slice(0, 6), [
    'exec',
    '-it',
    '--detach-keys=',
    '-e',
    'TERM=xterm-256color',
    '--workdir=/work',
  ])
  assert.ok(args.includes('--env=A=1'))
  assert.deepEqual(args.slice(-3), ['/tmp/.p', 'bash', '-l'])
})

test('sandbox-podman pty through the podman stub: spawn args, kill ends the session', async () => {
  // SANDBOX_PTY=0: the booted backend leaves node-pty alone even where it is installed
  const b = await boot({ plugins: ['sandbox-podman'], stub: true, env: { SANDBOX_PTY: '0' } })
  try {
    // without node-pty it reports exec (the fallback the console uses)
    const svc = b.kernel.services.get('sandbox')
    assert.equal((svc.impl ?? svc).capabilities().console, 'exec')
    const spawned = []
    const engine = createEngine(
      configFrom({ ...process.env, SANDBOX_PTY: '1' }, { baseDir: path.join(b.home, 'ws2') }),
      {
        loadPty: async () => ({
          spawn: (file, args, opts) => {
            const p = { file, args, opts, written: [], killed: [], dataFn: null, exitFn: null }
            p.onData = (fn) => (p.dataFn = fn)
            p.onExit = (fn) => (p.exitFn = fn)
            p.write = (d) => p.written.push(d)
            p.resize = (c, r) => (p.size = [c, r])
            p.kill = (sig) => {
              p.killed.push(sig)
              setImmediate(() => p.exitFn({ exitCode: 0, signal: 1 }))
            }
            spawned.push(p)
            return p
          },
        }),
      },
    )
    await engine.ptyReady
    const t = await engine.pty('s9', { argv: ['bash'], cols: 1000, rows: 2 })
    const p = spawned[0]
    assert.equal(p.file, configFrom(process.env).podman)
    assert.ok(p.args.includes('-it') && p.args.includes('TERM=xterm-256color'))
    assert.deepEqual([p.opts.cols, p.opts.rows], [500, 4], 'clamped')
    assert.equal(p.opts.name, 'xterm-256color')
    const out = []
    p.dataFn('early')
    t.onData((d) => out.push(d))
    assert.deepEqual(out, ['early'], 'output before onData is kept')
    t.write('ls\r')
    assert.deepEqual(p.written, ['ls\r'])
    const exits = []
    t.onExit((c) => exits.push(c))
    await t.kill()
    await until(() => exits.length === 1, 3000, 'exit')
    assert.deepEqual(exits, [null], 'killed by a signal')
    const killCall = b
      .stubArgv()
      .find((a) => a[0] === 'exec' && a.some((x) => /pkill -HUP -s/.test(x)))
    assert.ok(killCall, 'kill ended the shell session inside the container')
    assert.ok(p.killed.includes('SIGHUP'))
    await engine.stop()
  } finally {
    await b.close()
  }
})

// A real node-pty through the podman stub (which runs the command on the host): the terminal
// path end to end without podman. node-pty is optional: TEST_NODE_PTY=<path to node-pty's
// lib/index.js> or an installed node-pty (npm run pty:install).
let realPty = null
try {
  realPty = await import(process.env.TEST_NODE_PTY || 'node-pty')
} catch {
  // skipped
}
test(
  'sandbox-podman pty with a real node-pty (podman stub)',
  { skip: !realPty && 'node-pty not installed' },
  async () => {
    const b = await boot({ plugins: [], stub: true })
    let engine
    try {
      engine = createEngine(configFrom(process.env, { baseDir: path.join(b.home, 'ws3') }), {
        loadPty: async () => realPty,
      })
      await engine.ptyReady
      assert.equal(engine.capabilities().console, 'pty')
      const t = await engine.pty('sp', {
        argv: ['bash', '--norc', '--noprofile', '-i'],
        cols: 90,
        rows: 20,
      })
      let out = ''
      t.onData((d) => (out += d))
      const exits = []
      t.onExit((c) => exits.push(c))
      t.write('echo cols=$(tput cols) $((6*7))\r')
      await until(
        () => /cols=90 42/.test(out),
        5000,
        `tput through the pty: ${JSON.stringify(out.slice(-200))}`,
      )
      t.resize(120, 30)
      await wait(100)
      t.write('sleep 200; echo NOPE\r')
      await wait(300)
      t.write('\x03')
      t.write('echo after-c\r')
      await until(() => /after-c\r?\n/.test(out), 5000, 'Ctrl-C')
      assert.doesNotMatch(out, /\nNOPE/)
      t.write('sleep 222 &\r')
      await wait(300)
      await t.kill()
      await until(() => exits.length === 1, 5000, 'exit after kill')
      await wait(200)
      const ps = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' }).stdout
      assert.doesNotMatch(ps, /sleep 222|sleep 200/, 'the whole session ended')
    } finally {
      await engine?.stop()
      await b.close()
    }
  },
)

test('sandbox-console: /console default and inline (ephemeral) terminals', async () => {
  assert.throws(() => checkConfig({ openIn: 'popup' }), /openIn/)
  assert.equal(checkConfig({}).openIn, 'newtab')
  const b = await boot({
    plugins: ['sandbox-local', 'sandbox-console'],
    config: {
      plugins: {
        runtime: { 'sandbox-console': 'host:console' },
        config: { 'sandbox-console': { openIn: 'inline', ephemeralIdleS: 0.4 } },
        grants: {
          'sandbox-console': { approvals: { grant: ['sandbox_console_*'] } },
        },
      },
    },
  })
  try {
    const info = (await b.api('GET', `${P}/info`)).json
    assert.equal(info.openIn, 'inline')
    const client = await b.api('GET', `${P}/term-client.js`)
    assert.match(client.text, /export async function openTerminal/)
    // the page signs in with the browser's cookie: no API token, the request header on writes
    const html = (await b.api('GET', `${P}/`)).text
    assert.doesNotMatch(html, /x-harness-token|getToken/)
    assert.match(html, /'x-harness-request': '1'/)
    const chat = newSession(b)
    const sbx = b.kernel.services.get('sandbox')
    // the chat only in the body: the console (in its host) never reaches it
    const blind = (await b.api('POST', `${P}/open`, { target: chat, mode: 'pty' })).json
    assert.equal(blind.ok, false)
    assert.match(String(blind.error), /capability "sessions"/)
    const ptyLog = (sbx.impl ?? sbx).ptyLog
    // an inline terminal with heartbeats stays
    const keep = (
      await b.api('POST', `${P}/open?target=${chat}`, {
        target: chat,
        mode: 'pty',
        ephemeral: true,
      })
    ).json.result.term
    const open = events(b, info.session, 'tool_call').at(-1).payload
    assert.equal(open.args.ephemeral, true, 'ephemeral is in the audited open call')
    for (let i = 0; i < 6; i++) {
      assert.equal((await b.api('POST', `${P}/terms/${keep}/ping`, {})).json.ok, true)
      await wait(150)
    }
    assert.equal(ptyLog.open, 1, 'heartbeats keep it')
    // without heartbeats it is killed; a normal (page) terminal is not
    const page = (await b.api('POST', `${P}/open?target=${chat}`, { target: chat, mode: 'pty' }))
      .json.result.term
    await until(() => ptyLog.open === 1 && ptyLog.kills === 1, 3000, 'inline terminal reaped')
    assert.equal((await b.api('GET', `${P}/terms/${page}/tail?after=0`)).json.exited, null)
    await until(
      () =>
        events(b, info.session, 'console_output').some(
          (e) => e.payload.term === keep && 'exit' in e.payload,
        ),
      3000,
      'exit logged',
    )
  } finally {
    await b.close()
  }
})
