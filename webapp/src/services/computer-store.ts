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
    const refreshed = await client.computer.get({ id: computerId })
    set((state) => {
      const remaining = state.computers.filter((computer) => computer.id !== computerId)
      if (refreshed.deletedAt !== null) return { computers: remaining }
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
        const actual = await client.computer.get({ id })
        set((state) => ({
          computers: state.computers.map((computer) => (computer.id === id ? actual : computer)),
        }))
      }
      throw error
    }
  },
  async deleteComputer(id) {
    const client = getClient()
    if (!client) throw new Error('未连接服务器')
    try {
      await client.computer.delete({ id })
      invalidateComputerHealth(id)
      invalidateComputerStatus(id)
      set((state) => {
        const healthByComputerId = { ...state.healthByComputerId }
        delete healthByComputerId[id]
        const statusByComputerId = { ...state.statusByComputerId }
        delete statusByComputerId[id]
        return {
          computers: state.computers.filter((computer) => computer.id !== id),
          healthByComputerId,
          statusByComputerId,
        }
      })
    } catch (error) {
      if (isOutcomeUnknown(error)) {
        try {
          const actual = await client.computer.get({ id })
          if (actual.deletedAt !== null) {
            invalidateComputerHealth(id)
            invalidateComputerStatus(id)
          }
          set((state) => {
            if (actual.deletedAt === null) {
              return {
                computers: state.computers.map((computer) =>
                  computer.id === id ? actual : computer,
                ),
              }
            }
            const healthByComputerId = { ...state.healthByComputerId }
            delete healthByComputerId[id]
            const statusByComputerId = { ...state.statusByComputerId }
            delete statusByComputerId[id]
            return {
              computers: state.computers.filter((computer) => computer.id !== id),
              healthByComputerId,
              statusByComputerId,
            }
          })
        } catch (reconcileError) {
          if (isSdkError(reconcileError) && reconcileError.code === 'ComputerNotFound') {
            invalidateComputerHealth(id)
            invalidateComputerStatus(id)
            set((state) => {
              const healthByComputerId = { ...state.healthByComputerId }
              delete healthByComputerId[id]
              const statusByComputerId = { ...state.statusByComputerId }
              delete statusByComputerId[id]
              return {
                computers: state.computers.filter((computer) => computer.id !== id),
                healthByComputerId,
                statusByComputerId,
              }
            })
          } else {
            throw reconcileError
          }
        }
      }
      throw error
    }
  },
  refreshComputerHealth(computerId) {
    const existing = healthInFlight.get(computerId)
    if (existing) return existing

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
