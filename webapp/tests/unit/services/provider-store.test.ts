import { beforeEach, describe, expect, it, vi } from 'vitest'

const api = {
  list: vi.fn(),
  get: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
}
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ modelProvider: api }),
}))

import { useProviderStore } from '@/services/provider-store'

const summary = {
  id: 'provider-summary',
  order: 3,
  createdAt: 1,
  updatedAt: 2,
}

describe('Provider store summary/detail boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useProviderStore.setState({ providers: [], loading: false, error: null })
  })

  it('stores list summaries without inventing an env field', async () => {
    api.list.mockResolvedValue([summary])

    await useProviderStore.getState().fetchProviders()

    expect(useProviderStore.getState().providers).toEqual([summary])
    expect(useProviderStore.getState().providers[0]).not.toHaveProperty('env')
  })

  it('gets secret-bearing detail only for the explicit Provider ID', async () => {
    const detail = { ...summary, env: { MODEL: 'non-secret-test-value' } }
    api.get.mockResolvedValue(detail)

    await expect(useProviderStore.getState().getProviderDetail(summary.id)).resolves.toEqual(detail)

    expect(api.get).toHaveBeenCalledTimes(1)
    expect(api.get).toHaveBeenCalledWith({ id: summary.id })
  })
})
