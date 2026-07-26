import { describe, expect, it } from 'vitest'
import { classifyPiResumeFailure } from '../../../src/runtime/pi/worker-adapter'

describe('Pi Worker resume failure classification', () => {
  it.each([
    ["No session found matching 'missing'", 'not_found'],
    ['Session file is not a valid pi session: broken.jsonl', 'corrupt'],
    ['Unexpected token at line 1', 'corrupt'],
    ['Unsupported session schema version 99', 'incompatible'],
  ] as const)('classifies %s as %s', (message, expected) => {
    expect(classifyPiResumeFailure(new Error(message))).toBe(expected)
  })

  it.each([
    '401 unauthorized API key',
    'provider model not found',
    'connect ECONNREFUSED api.example.com',
    'socket timed out',
    'unknown startup failure',
  ])('keeps non-session failure fatal: %s', (message) => {
    expect(classifyPiResumeFailure(new Error(message))).toBeUndefined()
  })
})
