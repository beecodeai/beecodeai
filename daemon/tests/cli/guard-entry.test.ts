import { describe, expect, it } from 'vitest'
import { parseGuardInvocation } from '../../src/cli/guard-entry'

describe('parseGuardInvocation', () => {
  it('preserves every tool argument after the first separator', () => {
    expect(
      parseGuardInvocation(['__internal', 'guard', 'git', '--', '--help', '', '反斜杠\\']),
    ).toEqual({ kind: 'execute', tool: 'git', argv: ['--help', '', '反斜杠\\'] })
  })

  it.each([
    ['--json', '__internal', 'guard', 'git', '--', 'status'],
    ['__internal', '--json', 'guard', 'git', '--', 'status'],
    ['__internal', 'guard', '--json', 'git', '--', 'status'],
    ['__internal', 'guard', 'git', 'status'],
  ])('accepts the existing invocation shape %j', (...argv) => {
    expect(parseGuardInvocation(argv)).toEqual({ kind: 'execute', tool: 'git', argv: ['status'] })
  })

  it.each([
    ['__internal', 'guard', '--help'],
    ['__internal', 'guard', 'git', '--help'],
  ])('keeps Guard help terminal before the separator for %j', (...argv) => {
    expect(parseGuardInvocation(argv)).toEqual({ kind: 'help' })
  })

  it('keeps root version terminal before the separator', () => {
    expect(
      parseGuardInvocation(['__internal', 'guard', '--version', 'git', '--', 'status']),
    ).toEqual({ kind: 'version' })
  })

  it('rejects missing and unknown tools inside the Guard entry', () => {
    expect(parseGuardInvocation(['__internal', 'guard'])).toEqual({
      kind: 'error',
      message: "error: missing required argument 'tool'",
    })
    expect(parseGuardInvocation(['__internal', 'guard', 'svn', '--', 'status'])).toEqual({
      kind: 'error',
      message: 'guard: 不支持的工具 "svn"',
    })
  })
})
