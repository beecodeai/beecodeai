import { describe, expect, it } from 'vitest'
import { parseAntigravityAccountName } from '../../../src/runtime/antigravity/login-state'

describe('parseAntigravityAccountName', () => {
  it('extracts an email from login --status output', () => {
    expect(parseAntigravityAccountName('Signed in as dev@example.com\n')).toBe('dev@example.com')
  })

  it('falls back to the signed-in-as line and otherwise returns null', () => {
    expect(parseAntigravityAccountName('Signed in as Test User')).toBe('Test User')
    expect(parseAntigravityAccountName('')).toBeNull()
  })
})
