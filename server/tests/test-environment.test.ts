import { expect, it } from 'vitest'

it('runs the daemon test suite in the isolated dev environment', () => {
  expect(process.env.BEECODEAI_ENV).toBe('dev')
})
