import { create } from 'zustand'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities.js'
import { isSdkError } from '@/lib/sdk/errors.js'
import { getClient } from '@/services/agent-client.js'

interface RuntimeInfoState {
  itemsByComputerId: Record<number, RuntimeInfo[]>
  loadingByComputerId: Record<number, boolean>
  errorByComputerId: Record<number, string | null>
  fetchRuntimeInfos(computerId: number, options?: { force?: boolean }): Promise<void>
  markInstalling(computerId: number, runtimeType: string): void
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
        if (!client) throw new Error('未连接服务器')
        const response = await client.computer.runtimeInfo({ id: computerId })
        if (requestGeneration !== connectionGeneration) return
        set((state) => ({
          itemsByComputerId: { ...state.itemsByComputerId, [computerId]: response.items },
          loadingByComputerId: { ...state.loadingByComputerId, [computerId]: false },
        }))
      } catch (error) {
        if (requestGeneration !== connectionGeneration) return
        // 离线是预期业务状态；PermissionDenied（非 owner 访问设备内省读）也是预期，
        // 都不作为异常噪音上报，也不给用户可见错误；其余错误可能含英文/内部术语，
        // 不上界面，以 Error 实体作为首参记录，让全局诊断拦截器完整保留 message 与调用栈
        const offline = isSdkError(error) && error.code === 'ComputerOffline'
        const denied = isSdkError(error) && error.code === 'PermissionDenied'
        if (!offline && !denied) console.error(error)
        set((state) => {
          const itemsByComputerId = { ...state.itemsByComputerId }
          delete itemsByComputerId[computerId]
          return {
            itemsByComputerId,
            loadingByComputerId: { ...state.loadingByComputerId, [computerId]: false },
            errorByComputerId: {
              ...state.errorByComputerId,
              [computerId]: offline
                ? '电脑离线，暂时无法查看编程工具'
                : denied
                  ? null
                  : '暂时无法获取编程工具信息',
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
  markInstalling(computerId, runtimeType) {
    set((state) => ({
      itemsByComputerId: {
        ...state.itemsByComputerId,
        [computerId]: (state.itemsByComputerId[computerId] ?? []).map((item) =>
          item.type === runtimeType
            ? {
                ...item,
                installing: true,
                installPhase: undefined,
                installElapsedMs: undefined,
                error: undefined,
                errorDetail: undefined,
              }
            : item,
        ),
      },
    }))
  },
  reset() {
    connectionGeneration += 1
    activeClient = getClient()
    inFlight.clear()
    requestTokens.clear()
    set(initialState)
  },
}))
