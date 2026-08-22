import { create } from 'zustand'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities.js'
import { isSdkError } from '@/lib/sdk/errors.js'
import { getClient } from '@/services/agent-client.js'

interface RuntimeInfoState {
  itemsByComputerId: Record<number, RuntimeInfo[]>
  loadingByComputerId: Record<number, boolean>
  errorByComputerId: Record<number, string | null>
  fetchRuntimeInfos(computerId: number, options?: { force?: boolean }): Promise<void>
  reset(): void
}

const inFlight = new Map<number, Promise<void>>()
const requestTokens = new Map<number, symbol>()
let connectionGeneration = 0
let activeClient: ReturnType<typeof getClient> = null

const initialState = {
  itemsByComputerId: {} as Record<number, RuntimeInfo[]>,
  loadingByComputerId: {} as Record<number, boolean>,
  errorByComputerId: {} as Record<number, string | null>,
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
        // 原始错误可能含英文/内部术语，不上界面；经 console.error 进诊断日志保留事实
        console.error('[runtime-info] fetch failed:', error)
        const message =
          isSdkError(error) && error.code === 'ComputerOffline'
            ? '电脑离线，暂时无法查看编程工具'
            : '暂时无法获取编程工具信息'
        set((state) => {
          const itemsByComputerId = { ...state.itemsByComputerId }
          delete itemsByComputerId[computerId]
          return {
            itemsByComputerId,
            loadingByComputerId: { ...state.loadingByComputerId, [computerId]: false },
            errorByComputerId: {
              ...state.errorByComputerId,
              [computerId]: message,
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
