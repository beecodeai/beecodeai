import { create } from 'zustand'
import type { RuntimeInfo, SystemDependencyInfo } from '@/lib/schemas/computer-capabilities.js'
import { isSdkError } from '@/lib/sdk/errors.js'
import { getClient } from '@/services/agent-client.js'

/** status：只看装了没（Agent 配置页）；manage：含版本与升级信息（电脑详情页）。 */
export type RuntimeInfoView = 'status' | 'manage'

interface RuntimeInfoState {
  /** manage 槽：电脑详情页用（含版本、升级、依赖） */
  itemsByComputerId: Record<number, RuntimeInfo[]>
  dependenciesByComputerId: Record<number, SystemDependencyInfo[]>
  loadingByComputerId: Record<number, boolean>
  errorByComputerId: Record<number, string | null>
  /** status 槽：Agent 编辑/创建页用（只有安装态，无版本） */
  statusItemsByComputerId: Record<number, RuntimeInfo[]>
  statusLoadingByComputerId: Record<number, boolean>
  statusErrorByComputerId: Record<number, string | null>
  fetchRuntimeInfos(
    computerId: number,
    options?: { force?: boolean; view?: RuntimeInfoView },
  ): Promise<void>
  markInstalling(computerId: number, runtimeType: string): void
  markDependencyInstalling(computerId: number, dependencyId: SystemDependencyInfo['id']): void
  reset(): void
}

const inFlight = new Map<string, Promise<void>>()
const requestTokens = new Map<string, symbol>()
let connectionGeneration = 0
let activeClient: ReturnType<typeof getClient> = null

const initialState = {
  itemsByComputerId: {} as Record<number, RuntimeInfo[]>,
  dependenciesByComputerId: {} as Record<number, SystemDependencyInfo[]>,
  loadingByComputerId: {} as Record<number, boolean>,
  errorByComputerId: {} as Record<number, string | null>,
  statusItemsByComputerId: {} as Record<number, RuntimeInfo[]>,
  statusLoadingByComputerId: {} as Record<number, boolean>,
  statusErrorByComputerId: {} as Record<number, string | null>,
}

/** 两个视图分槽缓存：同一台电脑的 status 结果不能顶替 details 页要的升级信息。 */
function slotKey(computerId: number, view: RuntimeInfoView): string {
  return `${computerId}:${view}`
}

export const useRuntimeInfoStore = create<RuntimeInfoState>()((set, get) => ({
  ...initialState,
  fetchRuntimeInfos(computerId, options) {
    const view = options?.view ?? 'manage'
    const client = getClient()
    if (client !== activeClient) {
      activeClient = client
      connectionGeneration += 1
      inFlight.clear()
      requestTokens.clear()
      set(initialState)
    }

    const key = slotKey(computerId, view)
    const existing = inFlight.get(key)
    if (existing) return existing
    const cached =
      view === 'status'
        ? get().statusItemsByComputerId[computerId]
        : get().itemsByComputerId[computerId]
    const cachedError =
      view === 'status'
        ? get().statusErrorByComputerId[computerId]
        : get().errorByComputerId[computerId]
    if (!options?.force && (cached || cachedError)) return Promise.resolve()

    const requestGeneration = connectionGeneration
    const requestToken = Symbol(key)
    requestTokens.set(key, requestToken)
    const setLoading = (loading: boolean): void => {
      set((state) =>
        view === 'status'
          ? {
              statusLoadingByComputerId: {
                ...state.statusLoadingByComputerId,
                [computerId]: loading,
              },
            }
          : { loadingByComputerId: { ...state.loadingByComputerId, [computerId]: loading } },
      )
    }
    const request = (async () => {
      setLoading(true)
      if (view === 'status') {
        set((state) => ({
          statusErrorByComputerId: { ...state.statusErrorByComputerId, [computerId]: null },
        }))
      } else {
        set((state) => ({
          errorByComputerId: { ...state.errorByComputerId, [computerId]: null },
        }))
      }
      try {
        if (!client) throw new Error('未连接服务器')
        const response = await client.computer.runtimeInfo(
          view === 'status' ? { id: computerId, view } : { id: computerId },
        )
        if (requestGeneration !== connectionGeneration) return
        if (view === 'status') {
          set((state) => ({
            statusItemsByComputerId: {
              ...state.statusItemsByComputerId,
              [computerId]: response.items,
            },
            statusLoadingByComputerId: {
              ...state.statusLoadingByComputerId,
              [computerId]: false,
            },
          }))
        } else {
          set((state) => ({
            itemsByComputerId: { ...state.itemsByComputerId, [computerId]: response.items },
            dependenciesByComputerId: {
              ...state.dependenciesByComputerId,
              [computerId]: response.dependencies ?? [],
            },
            loadingByComputerId: { ...state.loadingByComputerId, [computerId]: false },
          }))
        }
      } catch (error) {
        if (requestGeneration !== connectionGeneration) return
        // 离线是预期业务状态；PermissionDenied（非 owner 访问设备内省读）也是预期，
        // 都不作为异常噪音上报，也不给用户可见错误；其余错误可能含英文/内部术语，
        // 不上界面，以 Error 实体作为首参记录，让全局诊断拦截器完整保留 message 与调用栈
        const offline = isSdkError(error) && error.code === 'ComputerOffline'
        const denied = isSdkError(error) && error.code === 'PermissionDenied'
        if (!offline && !denied) console.error(error)
        const message = offline
          ? '电脑离线，暂时无法查看编程软件'
          : denied
            ? null
            : '暂时无法获取编程软件信息'
        if (view === 'status') {
          set((state) => {
            const statusItemsByComputerId = { ...state.statusItemsByComputerId }
            delete statusItemsByComputerId[computerId]
            return {
              statusItemsByComputerId,
              statusLoadingByComputerId: {
                ...state.statusLoadingByComputerId,
                [computerId]: false,
              },
              statusErrorByComputerId: {
                ...state.statusErrorByComputerId,
                [computerId]: message,
              },
            }
          })
        } else {
          set((state) => {
            const itemsByComputerId = { ...state.itemsByComputerId }
            delete itemsByComputerId[computerId]
            const dependenciesByComputerId = { ...state.dependenciesByComputerId }
            delete dependenciesByComputerId[computerId]
            return {
              itemsByComputerId,
              dependenciesByComputerId,
              loadingByComputerId: { ...state.loadingByComputerId, [computerId]: false },
              errorByComputerId: { ...state.errorByComputerId, [computerId]: message },
            }
          })
        }
      } finally {
        if (requestTokens.get(key) === requestToken) {
          requestTokens.delete(key)
          inFlight.delete(key)
        }
      }
    })()

    inFlight.set(key, request)
    return request
  },
  markDependencyInstalling(computerId, dependencyId) {
    set((state) => ({
      dependenciesByComputerId: {
        ...state.dependenciesByComputerId,
        [computerId]: (state.dependenciesByComputerId[computerId] ?? []).map((item) =>
          item.id === dependencyId
            ? {
                ...item,
                status: 'installing',
                installPhase: undefined,
                installElapsedMs: undefined,
                error: undefined,
                errorCode: undefined,
                errorDetail: undefined,
              }
            : item,
        ),
      },
    }))
  },
  markInstalling(computerId, runtimeType) {
    // 安装是电脑详情页的动作，只改 manage 槽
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
