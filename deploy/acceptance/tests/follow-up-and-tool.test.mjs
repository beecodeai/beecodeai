import assert from 'node:assert/strict'
import test from 'node:test'
import { workfileReference } from '../verifier/scenarios/follow-up-and-tool.mjs'

test('accepts a canonical Workfile reference repeated in one comment', () => {
  const content =
    '[@管理员](mention://user/1) 已创建 [test-8591.txt](mention://workfile/2/2.txt)\n\n' +
    '[test-8591.txt](mention://workfile/2/2.txt)'
  assert.equal(workfileReference(content), 'mention://workfile/2/2.txt')
})

test('still rejects missing or multiple distinct Workfile references', () => {
  assert.throws(() => workfileReference('已创建，没有引用'), /canonical Workfile reference/)
  assert.throws(
    () =>
      workfileReference(
        '[a](mention://workfile/2/2.txt) [b](mention://workfile/2/3.txt)',
      ),
    /canonical Workfile reference/,
  )
})
