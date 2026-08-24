import { describe, expect, it } from 'vitest'
import { isCompiledBunMain } from '../../src/services/self-invocation'

describe('self invocation', () => {
  it('recognizes compiled Bun virtual entrypoints on POSIX and Windows', () => {
    expect(isCompiledBunMain('/$bunfs/root/cli/index.js')).toBe(true)
    expect(isCompiledBunMain('B:/~BUN/cli/index.js')).toBe(true)
    expect(isCompiledBunMain('B:\\~BUN\\cli\\index.js')).toBe(true)
    expect(isCompiledBunMain('C:\\repo\\daemon\\src\\cli\\index.ts')).toBe(false)
  })
})
