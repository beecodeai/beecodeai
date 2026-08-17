import { beforeEach, describe, expect, it, vi } from 'vitest'

const resolveExternalProduct = vi.hoisted(() => vi.fn())

vi.mock('../../../src/runtime/external-product', () => ({ resolveExternalProduct }))

import { getMimoVersion } from '../../../src/runtime/mimo/version'

describe('getMimoVersion', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns the installed MiMo Code product version', async () => {
    resolveExternalProduct.mockResolvedValue({ executable: '/usr/bin/mimo', version: '0.1.5' })

    await expect(getMimoVersion()).resolves.toBe('0.1.5')
    expect(resolveExternalProduct).toHaveBeenCalledWith('mimo')
  })

  it('returns undefined when MiMo Code is unavailable', async () => {
    resolveExternalProduct.mockResolvedValue(undefined)

    await expect(getMimoVersion()).resolves.toBeUndefined()
  })
})
