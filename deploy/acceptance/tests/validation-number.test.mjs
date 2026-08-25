import assert from 'node:assert/strict'
import test from 'node:test'
import { generateValidationNumber } from '../verifier/validation-number.mjs'

test('generates a decimal integer from 1000 through 9999', () => {
  const calls = []
  const value = generateValidationNumber((minimum, maximum) => {
    calls.push([minimum, maximum])
    return 4321
  })

  assert.equal(value, 4321)
  assert.deepEqual(calls, [[1000, 10_000]])
})

test('rejects a random source that violates the four-digit contract', () => {
  assert.throws(() => generateValidationNumber(() => 999), /four-digit integer/)
  assert.throws(() => generateValidationNumber(() => 10_000), /four-digit integer/)
})
