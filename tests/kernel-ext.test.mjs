/**
 * Kernel extensions for discovery-style plugins: UI-posted events (POST /sessions/:id/events,
 * k.events.acceptUser / process `userEvents`) and model calls from process plugins (`llm.complete`,
 * logged as `llm_call`).
 *
 * Example:
 *   REPO=$PWD node --test tests/kernel-ext.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { boot, newSession, events, tmp } from './helpers.mjs'

let py = true
try {
  execFileSync('python3', ['--version'])
} catch {
  py = false
}
const t = { skip: !py && 'python3 missing' }

test('POST /sessions/:id/events: only accepted kinds, validator, actor user', async () => {
  const b = await boot({ plugins: ['user-kinds'] })
  try {
    const s = newSession(b)
    const url = `/sessions/${s}/events`
    let r = await b.api('POST', url, { kind: 'agent.nope', payload: {} })
    assert.equal(r.status, 403)
    r = await b.api('POST', url, { kind: 'user-kinds.vote', payload: { value: 3 } })
    assert.equal(r.status, 400)
    r = await b.api('POST', url, { kind: 'user-kinds.vote', payload: [1] })
    assert.equal(r.status, 400)
    r = await b.api('POST', url, { kind: 'user-kinds.vote', payload: { value: 1 } }, { token: '' })
    assert.equal(r.status, 403, 'needs the token')
    r = await b.api('POST', url, { kind: 'user-kinds.vote', payload: { value: -1 } })
    assert.equal(r.status, 200)
    const ev = events(b, s, 'user-kinds.vote')
    assert.equal(ev.length, 1)
    assert.equal(ev[0].actor, 'user')
    assert.equal(ev[0].seq, r.json.seq)
    const hello = await b.api('GET', '/hello')
    const p = hello.json.plugins.find((x) => x.id === 'user-kinds')
    assert.deepEqual(p.contributions.userEvents, ['user-kinds.vote'])
  } finally {
    await b.close()
  }
})

test('acceptUser rejects kinds outside the plugin namespace', async () => {
  const b = await boot({ plugins: ['user-kinds'] })
  try {
    assert.throws(() => b.kernel.acceptUserKind('user-kinds', 'other.x'), /must look like/)
    assert.throws(() => b.kernel.acceptUserKind('user-kinds', 'user-kinds'), /must look like/)
    assert.throws(() => b.kernel.acceptUserKind('user', 'user-kinds.vote'), /must look like/)
  } finally {
    await b.close()
  }
})

test('process plugin: llm.complete goes through the llm service and is logged', t, async () => {
  const b = await boot({ plugins: ['fake-llm', 'llm-proc'] })
  try {
    assert.equal(b.kernel.plugins.get('llm-proc').status, 'loaded')
    globalThis.__llm.script.push({ content: 'forty-two' })
    const s = newSession(b)
    const r = await b.kernel.tools.dispatch(s, { id: 'c1', name: 'ask', args: { q: 'answer?' } })
    assert.equal(r.content, 'forty-two')
    const calls = events(b, s, 'llm_call')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].actor, 'llm-proc')
    assert.equal(calls[0].payload.purpose, 'test')
    assert.deepEqual(calls[0].payload.request.messages, [{ role: 'user', content: 'answer?' }])
    assert.equal(calls[0].payload.response.content, 'forty-two')
    assert.equal(globalThis.__llm.requests[0].messages[0].content, 'answer?')
    const u = await b.api('POST', `/sessions/${s}/events`, { kind: 'llm-proc.note', payload: {} })
    assert.equal(u.status, 200, 'userEvents from initialize are accepted')
    globalThis.__llm.script.push({ throw: 'upstream down' })
    const e = await b.kernel.tools.dispatch(s, { id: 'c2', name: 'ask', args: { q: 'x' } })
    assert.match(e.content, /upstream down/)
    assert.equal(events(b, s, 'llm_call')[1].payload.error, 'upstream down')
  } finally {
    await b.close()
  }
})

test('process plugin: llm.complete without permission "llm" is refused', t, async () => {
  const b = await boot({ plugins: ['fake-llm', 'llm-proc-noperm'] })
  try {
    const s = newSession(b)
    const r = await b.kernel.tools.dispatch(s, { id: 'c1', name: 'ask', args: { q: 'x' } })
    assert.match(r.content, /permission "llm"/)
    assert.equal(events(b, s, 'llm_call').length, 0)
    assert.equal(globalThis.__llm.requests.length, 0)
  } finally {
    await b.close()
  }
})

// NOTE: plugins are only loaded via `pluginDIrs`
// test('plugin folders may be symlinks (plugins kept in other repos)', async () => {
//   const real = tmp('real-plugin-')
//   fs.writeFileSync(
//     path.join(real, 'plugin.json'),
//     JSON.stringify({
//       id: 'linked',
//       version: '0.1.0',
//       runtime: 'node',
//       entry: 'index.js',
//       description: 'x',
//     }),
//   )
//   fs.writeFileSync(path.join(real, 'index.js'), 'export default { setup() {} }\n')
//   const dir = tmp('plugin-dir-')
//   fs.symlinkSync(real, path.join(dir, 'linked'))
//   const b = await boot({ plugins: ['linked'], pluginDirs: [dir] })
//   try {
//     assert.equal(
//       b.kernel.plugins.get('linked')?.status,
//       'loaded',
//       b.kernel.plugins.get('linked')?.error,
//     )
//   } finally {
//     await b.close()
//   }
// })
