import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ list: vi.fn() }))
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({ agent: { list: mocks.list } }),
}))

import { fromApi, useAgentStore } from '@/services/agent-store'

const base = {
  id: 2,
  computerId: 1,
  name: 'B',
  providerId: null,
  builtinModel: null,
  modelId: null,
  modelApi: null,
  reasoningEffort: null,
  toolsMode: null,
  description: '',
  runtimeType: 'claude',
  order: null,
  createdAt: 1,
  updatedAt: 1,
}

beforeEach(() => {
  mocks.list.mockReset()
  useAgentStore.setState(useAgentStore.getInitialState(), true)
})

describe('agent-store eligible projection', () => {
  it('fetchEligibleAgents 只请求 availableOnly 候选并映射 ownerStatus', async () => {
    mocks.list.mockResolvedValue([{ ...base, id: 1, ownerStatus: 'active' }])
    await useAgentStore.getState().fetchEligibleAgents()
    expect(mocks.list).toHaveBeenCalledWith({ availableOnly: true })
    expect(useAgentStore.getState().eligibleAgents.map((agent) => agent.id)).toEqual([1])
    expect(useAgentStore.getState().eligibleLoaded).toBe(true)
  })

  it('fromApi 缺省 ownerStatus 视为 active，disabled 保留', () => {
    expect(fromApi({ ...base, ownerStatus: 'disabled' } as never).ownerStatus).toBe('disabled')
    expect(fromApi(base as never).ownerStatus).toBe('active')
  })
})
