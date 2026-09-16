import { describe, expect, it } from 'vitest'
import { isCompiledBunMain, isEvalInvocation } from '../../src/services/self-invocation'

describe('self invocation', () => {
  it('recognizes compiled Bun virtual entrypoints on POSIX and Windows', () => {
    expect(isCompiledBunMain('/$bunfs/root/cli/index.js')).toBe(true)
    expect(isCompiledBunMain('B:/~BUN/cli/index.js')).toBe(true)
    expect(isCompiledBunMain('B:\\~BUN\\cli\\index.js')).toBe(true)
    expect(isCompiledBunMain('C:\\repo\\daemon\\src\\cli\\index.ts')).toBe(false)
  })

  it('recognizes eval invocations that must not re-run the eval program', () => {
    expect(isEvalInvocation(['-e', 'console.log(1)'], '/repo/daemon/[eval]')).toBe(true)
    expect(isEvalInvocation(['--eval', 'console.log(1)'], '/repo/daemon/[eval]')).toBe(true)
    expect(isEvalInvocation([], '/repo/daemon/[eval]')).toBe(true)
    expect(isEvalInvocation([], '/repo/daemon/src/cli/index.ts')).toBe(false)
    expect(isEvalInvocation(['--smol'], '/repo/daemon/src/index.ts')).toBe(false)
  })
})
