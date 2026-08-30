import { create } from 'zustand'
import type { MemoryPoolListItemResponse, MemoryPoolResponse } from '@/lib/schemas/memory-pools-api'
import { getClient } from './agent-client'
import { useAgentStore } from './agent-store'

interface MemoryPoolState {
  pools: MemoryPoolListItemResponse[]
  loading: boolean
  fetchPools: () => Promise<void>
  createPool: (name: string) => Promise<MemoryPoolResponse>
  renamePool: (id: number, name: string) => Promise<MemoryPoolResponse>
  deletePool: (id: number) => Promise<void>
  bindAgent: (agentId: number, memoryPoolId: number) => Promise<void>
  mergePools: (targetPoolId: number, sourcePoolIds: number[]) => Promise<MemoryPoolResponse>
}

function client() {
  const value = getClient()
  if (!value) throw new Error('未连接 Server')
  return value
}

export const useMemoryPoolStore = create<MemoryPoolState>()((set) => ({
  pools: [],
  loading: false,

  fetchPools: async () => {
    set({ loading: true })
    try {
      set({ pools: await client().memoryPool.list() })
    } finally {
      set({ loading: false })
    }
  },

  createPool: async (name) => {
    const created = await client().memoryPool.create(name)
    set((state) => ({ pools: [...state.pools, { ...created, memoryCount: 0 }] }))
    return created
  },

  renamePool: async (id, name) => {
    const updated = await client().memoryPool.rename(id, name)
    set((state) => ({
      pools: state.pools.map((pool) =>
        pool.id === id ? { ...updated, memoryCount: pool.memoryCount } : pool,
      ),
    }))
    return updated
  },

  deletePool: async (id) => {
    await client().memoryPool.delete(id)
    set((state) => ({ pools: state.pools.filter((pool) => pool.id !== id) }))
    await useAgentStore.getState().fetchAgents({ throwOnError: true })
  },

  bindAgent: async (agentId, memoryPoolId) => {
    await client().memoryPool.bind(agentId, memoryPoolId)
    await useAgentStore.getState().fetchAgents({ throwOnError: true })
  },

  mergePools: async (targetPoolId, sourcePoolIds) => {
    const { target } = await client().memoryPool.merge(targetPoolId, sourcePoolIds)
    await Promise.all([
      useMemoryPoolStore.getState().fetchPools(),
      useAgentStore.getState().fetchAgents({ throwOnError: true }),
    ])
    return target
  },
}))
