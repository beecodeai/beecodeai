import { create } from 'zustand'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities.js'
import { getClient } from '@/services/agent-client.js'

interface RuntimeInfoState {
  itemsByComputerId: Record<string, RuntimeInfo[]>
  loadingByComputerId: Record<string, boolean>
  errorByComputerId: Record<string, string | null>
  fetchRuntimeInfos(computerId: string, options?: { force?: boolean }): Promise<void>
  reset(): void
}

const inFlight = new Map<string, Promise<void>>()
const requestTokens = new Map<string, symbol>()
let connectionGeneration = 0
let activeClient: ReturnType<typeof getClient> = null

const initialState = {
  itemsByComputerId: {} as Record<string, RuntimeInfo[]>,
  loadingByComputerId: {} as Record<string, boolean>,
  errorByComputerId: {} as Record<string, string | null>,
}

export const useRuntimeInfoStore = create<RuntimeInfoState>()((set, get) => ({
  ...initialState,
  fetchRuntimeInfos(computerId, options) {
    const client = getClient()
    if (client !== activeClient) {
      activeClient = client
      connectionGeneration += 1
      inFlight.clear()
      requestTokens.clear()
      set(initialState)
    }

    const existing = inFlight.get(computerId)
    if (existing) return existing
    if (
      !options?.force &&
      (get().itemsByComputerId[computerId] || get().errorByComputerId[computerId])
    ) {
      return Promise.resolve()
    }

    const requestGeneration = connectionGeneration
    const requestToken = Symbol(computerId)
    requestTokens.set(computerId, requestToken)
    const request = (async () => {
      set((state) => ({
        loadingByComputerId: { ...state.loadingByComputerId, [computerId]: true },
        errorByComputerId: { ...state.errorByComputerId, [computerId]: null },
      }))
      try {
        if (!client) throw new Error('未连接 Server')
        const response = await client.computer.runtimeInfo({ computerId })
        if (requestGeneration !== connectionGeneration) return
        set((state) => ({
          itemsByComputerId: { ...state.itemsByComputerId, [computerId]: response.items },
          loadingByComputerId: { ...state.loadingByComputerId, [computerId]: false },
        }))
      } catch (error) {
        if (requestGeneration !== connectionGeneration) return
        set((state) => {
          const itemsByComputerId = { ...state.itemsByComputerId }
          delete itemsByComputerId[computerId]
          return {
            itemsByComputerId,
            loadingByComputerId: { ...state.loadingByComputerId, [computerId]: false },
            errorByComputerId: {
              ...state.errorByComputerId,
              [computerId]: error instanceof Error ? error.message : '加载 Runtime 信息失败',
            },
          }
        })
      } finally {
        if (requestTokens.get(computerId) === requestToken) {
          requestTokens.delete(computerId)
          inFlight.delete(computerId)
        }
      }
    })()

    inFlight.set(computerId, request)
    return request
  },
  reset() {
    connectionGeneration += 1
    activeClient = getClient()
    inFlight.clear()
    requestTokens.clear()
    set(initialState)
  },
}))
