import { describe, expect, it, vi } from 'vitest'

vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: vi.fn(),
}))

import { getClaudeVersion } from '../../../src/runtime/claude/version'
import { resolveExternalProduct } from '../../../src/runtime/external-product'

describe('getClaudeVersion', () => {
  it('reports the external Claude Code product version', async () => {
    vi.mocked(resolveExternalProduct).mockResolvedValue({
      executable: '/usr/bin/claude',
      version: '2.1.0 (Claude Code)',
    })

    await expect(getClaudeVersion()).resolves.toBe('2.1.0')
    expect(resolveExternalProduct).toHaveBeenCalledWith('claude')
  })

  it('returns undefined when claude is unavailable', async () => {
    vi.mocked(resolveExternalProduct).mockResolvedValue(undefined)
    await expect(getClaudeVersion()).resolves.toBeUndefined()
  })
})
