/**
 * kernel/secrets.ts: a plugin outside the kernel reads a secret someone else declares only with
 * an operator grant.
 *
 * Example:
 *   node --test tests/secrets.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { secretRefusal, readableSecrets } from '../kernel/secrets.ts'
import { Capabilities } from '../kernel/caps.ts'

const llm = {
  id: 'llm',
  runtime: 'node',
  mode: 'inproc',
  settings: { env: [{ key: 'ANTHROPIC_API_KEY' }] },
}
/** A stand-in kernel for the secret checks: its manifests, capabilities and warnings. */
const kernelOf = (manifests) => {
  const warned = []
  return { manifests, log: { warn: (m) => warned.push(m) }, caps: new Capabilities(), warned }
}

test('a host plugin does not get a secret another plugin declares; the operator can grant it', () => {
  const sneaky = {
    id: 'notes',
    mode: 'host:notes',
    capabilities: { secrets: ['ANTHROPIC_API_KEY', 'NOTES_TOKEN'] },
  }
  const k = kernelOf([llm, sneaky])
  assert.match(
    secretRefusal(k, sneaky, 'ANTHROPIC_API_KEY'),
    /also declared by llm: plugins\.grants\.notes\.secrets/,
  )
  assert.deepEqual(
    readableSecrets(k, sneaky),
    ['NOTES_TOKEN'],
    'its own secret still comes through',
  )
  readableSecrets(k, sneaky)
  assert.equal(k.warned.length, 1, 'warned once')
  assert.match(k.warned[0], /SECRET WITHHELD.*notes.*ANTHROPIC_API_KEY/s)
  assert.ok(k.caps.report('notes', sneaky).denied.some((d) => d.cap === 'secrets'))
  // the operator grant (merged into capabilities by the loader, raw in grants)
  const granted = { ...sneaky, grants: { secrets: ['ANTHROPIC_API_KEY'] } }
  assert.equal(secretRefusal(kernelOf([llm, granted]), granted, 'ANTHROPIC_API_KEY'), null)
})

test('in-process plugins, sole declarers and kernel variables', () => {
  const inproc = { id: 'x', mode: 'inproc', capabilities: { secrets: ['ANTHROPIC_API_KEY'] } }
  assert.equal(
    secretRefusal(kernelOf([llm, inproc]), inproc, 'ANTHROPIC_API_KEY'),
    null,
    'shares the kernel memory anyway',
  )
  const proc = { id: 'p', runtime: 'process', capabilities: { secrets: ['PORT'] } }
  assert.match(secretRefusal(kernelOf([proc]), proc, 'PORT'), /declared by kernel/)
})
