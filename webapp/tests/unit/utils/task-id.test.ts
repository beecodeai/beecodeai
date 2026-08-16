import { describe, expect, it } from 'vitest'
import { parseTaskIdParam } from '../../../src/utils/task-id'

describe('parseTaskIdParam', () => {
  it('parses positive integer route parameters', () => {
    expect(parseTaskIdParam('1')).toBe(1)
    expect(parseTaskIdParam('161213')).toBe(161213)
  })

  it.each([undefined, '', 'abc', '0', '-1', '1.2'])('rejects invalid Task ID %s', (value) => {
    expect(parseTaskIdParam(value)).toBeUndefined()
  })
})
