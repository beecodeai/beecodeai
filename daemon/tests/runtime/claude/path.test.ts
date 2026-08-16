import { afterEach, describe, expect, it, vi } from 'vitest'

const resolveExternalProduct = vi.hoisted(() => vi.fn())

vi.mock('../../../src/runtime/external-product', () => ({ resolveExternalProduct }))

import { findClaudeCodePath } from '../../../src/runtime/claude/path'

describe('findClaudeCodePath', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('returns the discovered external Claude Code executable', async () => {
    resolveExternalProduct.mockResolvedValue({
      executable: '/usr/local/bin/claude',
      version: '2.1.0',
    })

    await expect(findClaudeCodePath()).resolves.toBe('/usr/local/bin/claude')
    expect(resolveExternalProduct).toHaveBeenCalledWith('claude')
  })

  it('returns undefined when Claude Code is unavailable', async () => {
    resolveExternalProduct.mockResolvedValue(undefined)

    await expect(findClaudeCodePath()).resolves.toBeUndefined()
  })
})
