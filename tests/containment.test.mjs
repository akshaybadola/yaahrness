/**
 * Path containment: a sibling whose name starts with the base name is outside it. These helpers
 * guard plugin asset folders (kernel within, used by serveAsset and containedDir) and sandbox mount
 * roots (sdk insideRoot); a prefix check without the separator would let /p/notify-evil pass as
 * inside /p/notify.
 *
 * Example:
 *   REPO=$PWD node --test tests/containment.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { within } from '../kernel/util.ts'
import { insideRoot } from '../sdk/roots.ts'

for (const [name, inside] of [
  ['within', within],
  ['insideRoot', insideRoot],
]) {
  test(`${name}: the base itself and paths below it are inside`, () => {
    assert.equal(inside('/p/notify', '/p/notify'), true)
    assert.equal(inside('/p/notify', '/p/notify/ui/panel.ts'), true)
  })

  test(`${name}: a sibling sharing the name prefix is outside`, () => {
    assert.equal(inside('/p/notify', '/p/notify-evil'), false)
    assert.equal(inside('/p/notify', '/p/notify-evil/x.ts'), false)
    assert.equal(inside('/p/notify', '/p/notify.bak'), false)
    assert.equal(inside('/p/notify', '/p/notifyx'), false)
  })

  test(`${name}: parents and unrelated paths are outside`, () => {
    assert.equal(inside('/p/notify', '/p'), false)
    assert.equal(inside('/p/notify', '/'), false)
    assert.equal(inside('/p/notify', '/q/notify'), false)
  })
}
