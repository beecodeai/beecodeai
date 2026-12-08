import { create } from 'zustand'
import type { Computer, ComputerResource, ComputerStatus } from '@/lib/schemas/computers-api'
import { errorText, isSdkError } from '@/lib/sdk'
import type { HealthStatus } from '@/pages/computers/resource-format'
import { deriveHealth } from '@/pages/computers/resource-format'
import { getClient } from '@/services/agent-client'
import type { StoreRefreshOptions } from '@/services/store-refresh-options'

export interface ComputerHealthEntry {
  reachability: 'unknown' | 'loading' | 'online' | 'offline' | 'error'
  resource: ComputerResource | null
  health: HealthStatus | null
  errorCode: string | null
  error: string | null
  fetchedAt: number | null
  loading: boolean
}

/**
 * 电脑实时状态的全局唯一副本（SSOT）：computer/status 的权威结果。
 * 列表页、详情页都只读这一份，升级轮询结果也写回这里。
 */
export interface ComputerStatusEntry {
  status: ComputerStatus | null
  loading: boolean
  error: string | null
}

interface ComputerState {
  computers: Computer[]
  /** 是否已至少取回一次列表（成功或失败）；用于区分「未加载」与「确实没有电脑」。 */
  loaded: boolean
  loading: boolean
  error: string | null
  healthByComputerId: Record<number, ComputerHealthEntry>
  statusByComputerId: Record<number, ComputerStatusEntry>
  fetchComputers(options?: StoreRefreshOptions): Promise<void>
  refreshComputer(computerId: number): Promise<void>
  createComputer(name: string): Promise<Computer>
  renameComputer(id: number, name: string): Promise<void>
  deleteComputer(id: number): Promise<void>
  refreshComputerHealth(computerId: number): Promise<void>
  refreshComputerHealthList(computerIds: number[]): Promise<void>
  refreshComputerStatus(computerId: number): Promise<ComputerStatus | null>
  refreshComputerStatusList(computerIds: number[]): Promise<void>
  applyComputerStatus(computerId: number, status: ComputerStatus): void
  reset(): void
}

const healthInFlight = new Map<number, Promise<void>>()
const healthVersions = new Map<number, number>()
let healthGeneration = 0

const statusInFlight = new Map<number, Promise<ComputerStatus | null>>()
const statusVersions = new Map<number, number>()
let statusGeneration = 0

function invalidateComputerHealth(computerId: number): void {
  healthVersions.set(computerId, (healthVersions.get(computerId) ?? 0) + 1)
  healthInFlight.delete(computerId)
}

function invalidateComputerStatus(computerId: number): void {
  statusVersions.set(computerId, (statusVersions.get(computerId) ?? 0) + 1)
  statusInFlight.delete(computerId)
}

type ComputerSetState = (
  partial: Partial<ComputerState> | ((state: ComputerState) => Partial<ComputerState>),
) => void

/** 已删除（或确认已删）的电脑从列表与健康/状态缓存一并移除。 */
function removeComputerState(set: ComputerSetState, computerId: number): void {
  invalidateComputerHealth(computerId)
  invalidateComputerStatus(computerId)
  set((state) => {
    const healthByComputerId = { ...state.healthByComputerId }
    delete healthByComputerId[computerId]
    const statusByComputerId = { ...state.statusByComputerId }
    delete statusByComputerId[computerId]
    return {
      computers: state.computers.filter((computer) => computer.id !== computerId),
      healthByComputerId,
      statusByComputerId,
    }
  })
}

function isComputerOffline(error: unknown): boolean {
  return isSdkError(error) && error.code === 'ComputerOffline'
}

function isOutcomeUnknown(error: unknown): boolean {
  return isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')
}

const initialState = {
  computers: [] as Computer[],
  loaded: false,
  loading: false,
  error: null as string | null,
  healthByComputerId: {} as Record<number, ComputerHealthEntry>,
  statusByComputerId: {} as Record<number, ComputerStatusEntry>,
}

export const useComputerStore = create<ComputerState>()((set) => ({
  ...initialState,
  async fetchComputers(options) {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    if (options?.shouldCommit?.() !== false) set({ loading: true, error: null })
    try {
      const computers = await client.computer.list()
      if (options?.shouldCommit?.() !== false) set({ computers, loading: false, loaded: true })
    } catch (error) {
      if (options?.shouldCommit?.() !== false)
        set({
          loading: false,
          loaded: true,
          error: errorText(error),
        })
      throw error
    }
  },
  async refreshComputer(computerId) {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    let refreshed: Computer
    try {
      refreshed = await client.computer.get({ id: computerId })
    } catch (error) {
      // 软删=删除：get 对已删电脑返回 404，这一提示与列表刷新同口径，从本机移除。
      if (!isSdkError(error) || error.code !== 'ComputerNotFound') throw error
      removeComputerState(set, computerId)
      return
    }
    set((state) => {
      const existingIndex = state.computers.findIndex((computer) => computer.id === computerId)
      if (existingIndex < 0) return { computers: [...state.computers, refreshed] }
      const computers = [...state.computers]
      computers[existingIndex] = refreshed
      return { computers }
    })
  },
  async createComputer(name) {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    try {
      const result = await client.computer.create({ name: name.trim() })
      const created = await client.computer.get({ id: result.computerId })
      set((state) => ({ computers: [...state.computers, created] }))
      return created
    } catch (error) {
      if (isOutcomeUnknown(error)) {
        set({ computers: await client.computer.list() })
      }
      throw error
    }
  },
  async renameComputer(id, name) {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    try {
      const updated = await client.computer.rename({ id, name: name.trim() })
      set((state) => ({
        computers: state.computers.map((computer) => (computer.id === id ? updated : computer)),
      }))
    } catch (error) {
      if (isOutcomeUnknown(error)) {
        try {
          const actual = await client.computer.get({ id })
          set((state) => ({
            computers: state.computers.map((computer) => (computer.id === id ? actual : computer)),
          }))
        } catch (reconcileError) {
          // 软删=删除：回读 404 说明电脑已被删除，按删除处理。
          if (!isSdkError(reconcileError) || reconcileError.code !== 'ComputerNotFound')
            throw reconcileError
          removeComputerState(set, id)
        }
      }
      throw error
    }
  },
  async deleteComputer(id) {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    try {
      await client.computer.delete({ id })
      removeComputerState(set, id)
    } catch (error) {
      if (isOutcomeUnknown(error)) {
        try {
          const actual = await client.computer.get({ id })
          // get 只会返回未删除的电脑：回读成功说明删除未提交，保留本机条目。
          set((state) => ({
            computers: state.computers.map((computer) => (computer.id === id ? actual : computer)),
          }))
        } catch (reconcileError) {
          // 软删=删除：回读 404 即删除已提交。
          if (!isSdkError(reconcileError) || reconcileError.code !== 'ComputerNotFound')
            throw reconcileError
          removeComputerState(set, id)
        }
      }
      throw error
    }
  },
  refreshComputerHealth(computerId) {
    const existing = healthInFlight.get(computerId)
    if (existing) return existing

    // 可达性以服务端经 WS 维护的 computers.reachability 为准：已知不在线的电脑不再问 daemon。
    // 对离线电脑的每次请求都必然 503（ComputerOffline），而它的恢复由 computer.updated 事件推过来。
    const known = useComputerStore.getState().computers.find((item) => item.id === computerId)
    if (known && known.reachability !== 'online') {
      const offline = known.reachability === 'offline'
      set((state) => ({
        healthByComputerId: {
          ...state.healthByComputerId,
          [computerId]: {
            // 保留上一次成功的快照（与请求失败后的结果一致），只更新可达性结论
            ...(state.healthByComputerId[computerId] ?? {
              resource: null,
              health: null,
              errorCode: null,
              fetchedAt: null,
            }),
            reachability: known.reachability,
            errorCode: offline ? 'ComputerOffline' : null,
            error: offline ? '电脑离线' : null,
            loading: false,
          },
        },
      }))
      return Promise.resolve()
    }

    const requestGeneration = healthGeneration
    const requestVersion = healthVersions.get(computerId) ?? 0
    const request = (async () => {
      set((state) => ({
        healthByComputerId: {
          ...state.healthByComputerId,
          [computerId]: {
            ...(state.healthByComputerId[computerId] ?? {
              reachability: 'unknown',
              resource: null,
              health: null,
              errorCode: null,
              error: null,
              fetchedAt: null,
            }),
            reachability: state.healthByComputerId[computerId]?.reachability ?? 'unknown',
            loading: true,
            error: null,
          },
        },
      }))

      const client = getClient()
      if (!client) {
        set((state) => ({
          healthByComputerId: {
            ...state.healthByComputerId,
            [computerId]: {
              ...state.healthByComputerId[computerId],
              errorCode: null,
              error: '未连接服务器',
              loading: false,
            },
          },
        }))
        return
      }

      try {
        const resource = await client.computer.resource({ id: computerId })
        if (
          requestGeneration !== healthGeneration ||
          requestVersion !== (healthVersions.get(computerId) ?? 0)
        )
          return
        set((state) => ({
          healthByComputerId: {
            ...state.healthByComputerId,
            [computerId]: {
              reachability: 'online',
              resource,
              health: deriveHealth(resource),
              errorCode: null,
              error: null,
              fetchedAt: Date.now(),
              loading: false,
            },
          },
        }))
      } catch (resourceError) {
        let reachability: ComputerHealthEntry['reachability'] = 'error'
        let message: string
        if (isComputerOffline(resourceError)) {
          reachability = 'offline'
          message = '电脑离线'
        } else {
          let statusOffline = false
          try {
            await client.computer.status({ id: computerId })
            reachability = 'online'
          } catch (statusError) {
            statusOffline = isComputerOffline(statusError)
            if (statusOffline) reachability = 'offline'
          }
          // 离线是预期状态，不调用 errorText（它无条件 console.error）；其余错误保留原始诊断。
          message = statusOffline ? '电脑离线' : errorText(resourceError)
        }
        if (
          requestGeneration !== healthGeneration ||
          requestVersion !== (healthVersions.get(computerId) ?? 0)
        )
          return
        set((state) => ({
          healthByComputerId: {
            ...state.healthByComputerId,
            [computerId]: {
              ...(state.healthByComputerId[computerId] ?? {
                resource: null,
                health: null,
                errorCode: null,
                fetchedAt: null,
              }),
              reachability,
              errorCode: isSdkError(resourceError) ? resourceError.code : null,
              // 设备资源内省读已收 owner+超管：非 owner 的 403 是预期，不给用户可见错误
              error:
                isSdkError(resourceError) && resourceError.code === 'PermissionDenied'
                  ? null
                  : message,
              loading: false,
            },
          },
        }))
      }
    })().finally(() => {
      if (healthInFlight.get(computerId) === request) healthInFlight.delete(computerId)
    })

    healthInFlight.set(computerId, request)
    return request
  },
  async refreshComputerHealthList(computerIds) {
    await Promise.all(
      computerIds.map((id) => useComputerStore.getState().refreshComputerHealth(id)),
    )
  },
  refreshComputerStatus(computerId) {
    const existing = statusInFlight.get(computerId)
    if (existing) return existing

    const requestGeneration = statusGeneration
    const requestVersion = statusVersions.get(computerId) ?? 0
    const request = (async (): Promise<ComputerStatus | null> => {
      // 已有 status 时后台重取，不进入 loading，避免挂载/连接变化闪「正在读取…」
      set((state) => {
        const previousStatus = state.statusByComputerId[computerId]?.status ?? null
        return {
          statusByComputerId: {
            ...state.statusByComputerId,
            [computerId]: {
              status: previousStatus,
              loading: previousStatus === null,
              error: null,
            },
          },
        }
      })

      const client = getClient()
      if (!client) {
        if (
          requestGeneration === statusGeneration &&
          requestVersion === (statusVersions.get(computerId) ?? 0)
        )
          set((state) => ({
            statusByComputerId: {
              ...state.statusByComputerId,
              [computerId]: { status: null, loading: false, error: '未连接服务器' },
            },
          }))
        return null
      }

      try {
        const status = await client.computer.status({ id: computerId })
        if (
          requestGeneration !== statusGeneration ||
          requestVersion !== (statusVersions.get(computerId) ?? 0)
        )
          return null
        set((state) => ({
          statusByComputerId: {
            ...state.statusByComputerId,
            [computerId]: { status, loading: false, error: null },
          },
        }))
        return status
      } catch (error) {
        if (
          requestGeneration !== statusGeneration ||
          requestVersion !== (statusVersions.get(computerId) ?? 0)
        )
          return null
        set((state) => ({
          statusByComputerId: {
            ...state.statusByComputerId,
            [computerId]: {
              status: null,
              loading: false,
              // 与健康轮询同口径：离线是预期状态，不在 error 级记录。
              error: isComputerOffline(error) ? '电脑离线' : errorText(error),
            },
          },
        }))
        return null
      }
    })().finally(() => {
      if (statusInFlight.get(computerId) === request) statusInFlight.delete(computerId)
    })

    statusInFlight.set(computerId, request)
    return request
  },
  async refreshComputerStatusList(computerIds) {
    await Promise.all(
      computerIds.map((id) => useComputerStore.getState().refreshComputerStatus(id)),
    )
  },
  applyComputerStatus(computerId, status) {
    set((state) => ({
      statusByComputerId: {
        ...state.statusByComputerId,
        [computerId]: { status, loading: false, error: null },
      },
    }))
  },
  reset: () => {
    healthGeneration += 1
    healthInFlight.clear()
    healthVersions.clear()
    statusGeneration += 1
    statusInFlight.clear()
    statusVersions.clear()
    set(initialState)
  },
}))
