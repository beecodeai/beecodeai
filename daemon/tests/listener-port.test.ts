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
    process.env.BEECODEAI_ENV = 'v6-test1'
    expect(resolveListenerPort()).toBe(9701)
  })

  it('falls back to the compiled deploy port for the default deployment', () => {
    process.env.BEECODEAI_ENV = 'v6'
    expect(resolveListenerPort()).toBe(9690)
  })

  it('falls back to PORT/DEV_PORT for dev and other environments', () => {
    process.env.BEECODEAI_ENV = 'dev'
    expect(resolveListenerPort()).toBe(9628)
    process.env.PORT = '9611'
    expect(resolveListenerPort()).toBe(9611)
  })

  it('rejects an invalid explicit port', () => {
    for (const bad of ['abc', '0', '70000']) {
      process.env.BEECODEAI_PORT = bad
      expect(() => resolveListenerPort()).toThrow(/invalid BEECODEAI_PORT/)
    }
  })
})
