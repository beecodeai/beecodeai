import assert from 'node:assert/strict'
import test from 'node:test'
import { hasVisibleEmailLikeIdentity } from './ui.mjs'

function element(text, displayed) {
  return {
    isDisplayed: async () => displayed,
    getText: async () => text,
  }
}

test('profile identity check returns only a boolean for visible email-like text', async () => {
  assert.equal(
    await hasVisibleEmailLikeIdentity([
      element('hidden@example.invalid', false),
      element('Acceptance User', true),
      element('visible@example.invalid', true),
    ]),
    true,
  )
  assert.equal(
    await hasVisibleEmailLikeIdentity([
      element('hidden@example.invalid', false),
      element('Acceptance User', true),
    ]),
    false,
  )
})
