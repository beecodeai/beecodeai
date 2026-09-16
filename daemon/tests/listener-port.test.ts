import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveListenerPort } from '../src/env-config'

const KEYS = ['BEECODEAI_ENV', 'BEECODEAI_PORT', 'PORT'] as const
let saved: Record<string, string | undefined> = {}

beforeEach(() => {
  saved = {}
  for (const key of KEYS) {
    saved[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

describe('resolveListenerPort', () => {
  it('prefers an explicit BEECODEAI_PORT for any deployment', () => {
    process.env.BEECODEAI_PORT = '9701'
    expect(resolveListenerPort()).toBe(9701)
    process.env.BEECODEAI_ENV = 'v6'
    expect(resolveListenerPort()).toBe(9701)
  })

  it('accepts an explicit PORT for any deployment', () => {
    process.env.PORT = '9702'
    process.env.BEECODEAI_ENV = 'v6'
    expect(resolveListenerPort()).toBe(9702)
  })

  it('prefers BEECODEAI_PORT over PORT', () => {
    process.env.BEECODEAI_PORT = '9701'
    process.env.PORT = '9702'
    expect(resolveListenerPort()).toBe(9701)
  })

  it('defaults to 0 (OS-assigned) when neither port is set', () => {
    process.env.BEECODEAI_ENV = 'v6'
    expect(resolveListenerPort()).toBe(0)
    process.env.BEECODEAI_ENV = 'dev'
    expect(resolveListenerPort()).toBe(0)
  })

  it('rejects invalid explicit ports', () => {
    for (const bad of ['abc', '0', '70000']) {
      process.env.BEECODEAI_PORT = bad
      expect(() => resolveListenerPort()).toThrow(/invalid BEECODEAI_PORT/)
    }
    delete process.env.BEECODEAI_PORT
    for (const bad of ['abc', '0', '70000']) {
      process.env.PORT = bad
      expect(() => resolveListenerPort()).toThrow(/invalid PORT/)
    }
  })
})
