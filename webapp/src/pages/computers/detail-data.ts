/**
 * 电脑详情 / 资源监控页共享数据层
 *
 * 两个独立页面各自挂载本 hook（同一时刻只挂载一个），
 * 拿到同一份中心事实、实时资源与操作动作。
 * 错误码一律人话化，未知结果先回读中心事实。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { Computer } from '@/lib/schemas/computers-api'
import type { ConnectionStatus } from '@/lib/sdk'
import { isSdkError } from '@/lib/sdk'
import { getClient, onStatus } from '@/services/agent-client'
import { type ComputerHealthEntry, useComputerStore } from '@/services/computer-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

function errorCode(error: unknown): string | undefined {
  if (isSdkError(error)) return error.code
  if (typeof error === 'object' && error !== null && 'code' in error) {
    return String((error as { code: unknown }).code)
  }
  return undefined
}

export function errorMessage(error: unknown, fallback: string): string {
  const code = errorCode(error)
  if (code === 'ComputerOffline') return '电脑离线'
  if (code === 'RuntimeUnavailable') return 'Runtime 信息当前不可用'
  if (code === 'OutcomeUnknown' || code === 'Timeout') {
    return '操作结果未知，已重新读取中心事实，请确认后再操作'
  }
  return error instanceof Error ? error.message : fallback
}

type DaemonBuild =
  | { computerId: number | undefined; state: 'loading'; buildId?: never }
  | { computerId: number | undefined; state: 'ready'; buildId?: string }
  | { computerId: number | undefined; state: 'unavailable'; buildId?: never }

function daemonBuildText(build: DaemonBuild): string {
  if (build.state === 'loading') return '正在读取…'
  if (build.state === 'unavailable') return '暂不可获取'
  return build.buildId ?? '开发构建'
}

/** 详情/资源页共享的数据与动作；computer 判空由 ComputerPageGate 收口 */
export interface ComputerDetailData {
  computerId: number
  computer: Computer
  health: ComputerHealthEntry | undefined
  runtimeInfos: RuntimeInfo[]
  runtimeLoading: boolean
  runtimeError: string | null
  daemonBuildTextValue: string
  deleted: boolean
  deletedCommitted: boolean
  mutationError: string | null
  lastKnown: boolean
  closingSessionId: number | null
  refreshAll(): Promise<void>
  rename(name: string): Promise<void>
  remove(): Promise<void>
  closeSession(sessionId: number): Promise<void>
}

export function useComputerDetailData(computerId: number | undefined) {
  const existing = useComputerStore((state) =>
    computerId === undefined ? undefined : state.computers.find((item) => item.id === computerId),
  )
  const health = useComputerStore((state) =>
    computerId === undefined ? undefined : state.healthByComputerId[computerId],
  )
  const refreshComputerHealth = useComputerStore((state) => state.refreshComputerHealth)
  const [computer, setComputer] = useState<Computer | null>(existing ?? null)
  const [centralLoading, setCentralLoading] = useState(!existing)
  const [centralError, setCentralError] = useState<string | null>(null)
  const runtimeInfos = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.itemsByComputerId[computerId],
  )
  const runtimeLoading = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.loadingByComputerId[computerId],
  )
  const runtimeError = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.errorByComputerId[computerId],
  )
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)
  const [deletedCommitted, setDeletedCommitted] = useState(false)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [closingSessionId, setClosingSessionId] = useState<number | null>(null)
  const [, setClock] = useState(0)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const currentComputerId = useRef(computerId)
  currentComputerId.current = computerId
  const realtimeGeneration = useRef(0)
  const [daemonBuild, setDaemonBuild] = useState<DaemonBuild>({ computerId, state: 'loading' })
  const currentDaemonBuild: DaemonBuild =
    daemonBuild.computerId === computerId ? daemonBuild : { computerId, state: 'loading' }

  const loadCentral = useCallback(async (): Promise<Computer | null> => {
    if (computerId === undefined) return null
    const requestedComputerId = computerId
    const client = getClient()
    if (!client) return null
    setCentralLoading(true)
    setCentralError(null)
    try {
      const value = await client.computer.get({ id: requestedComputerId })
      if (currentComputerId.current !== requestedComputerId) return null
      setComputer(value)
      return value
    } catch (error) {
      if (currentComputerId.current !== requestedComputerId) return null
      if (isSdkError(error) && error.code === 'ComputerNotFound') {
        setComputer(null)
        setCentralError('电脑不存在')
      } else {
        setCentralError(errorMessage(error, '中心信息不可用'))
      }
      return null
    } finally {
      if (currentComputerId.current === requestedComputerId) setCentralLoading(false)
    }
  }, [computerId])

  const loadRealtime = useCallback(
    async (forceRuntime = false) => {
      if (computerId === undefined) return
      const requestedComputerId = computerId
      const generation = ++realtimeGeneration.current
      const isCurrent = () =>
        currentComputerId.current === requestedComputerId &&
        realtimeGeneration.current === generation
      const client = getClient()
      setDaemonBuild({ computerId: requestedComputerId, state: 'loading' })
      await Promise.all([
        refreshComputerHealth(requestedComputerId),
        fetchRuntimeInfos(requestedComputerId, { force: forceRuntime }),
        client
          ? client.computer
              .status({ computerId: requestedComputerId })
              .then((status) => {
                if (!isCurrent()) return
                setDaemonBuild(
                  status.buildId
                    ? { computerId: requestedComputerId, state: 'ready', buildId: status.buildId }
                    : { computerId: requestedComputerId, state: 'ready' },
                )
              })
              .catch(() => {
                if (isCurrent())
                  setDaemonBuild({ computerId: requestedComputerId, state: 'unavailable' })
              })
          : Promise.resolve().then(() => {
              if (isCurrent())
                setDaemonBuild({ computerId: requestedComputerId, state: 'unavailable' })
            }),
      ])
    },
    [computerId, fetchRuntimeInfos, refreshComputerHealth],
  )

  useEffect(
    () =>
      onStatus((status) => {
        setConnectionStatus(status)
        if (status === 'disconnected') {
          realtimeGeneration.current++
          setDaemonBuild({ computerId: currentComputerId.current, state: 'unavailable' })
        }
      }),
    [],
  )

  useEffect(() => {
    let active = true
    void (async () => {
      const central = await loadCentral()
      if (!active) return
      if (central?.deletedAt === null) await loadRealtime()
      else if (central === null && currentComputerId.current === computerId)
        setDaemonBuild({ computerId, state: 'unavailable' })
    })()
    return () => {
      active = false
    }
  }, [computerId, loadCentral, loadRealtime])

  // 定时重渲染，让「X 分钟前」保持新鲜
  useEffect(() => {
    const timer = window.setInterval(() => setClock((value) => value + 1), 30_000)
    return () => window.clearInterval(timer)
  }, [])

  async function refreshAll() {
    const central = await loadCentral()
    if (central?.deletedAt === null) await loadRealtime(true)
  }

  const rename = useCallback(
    async (name: string) => {
      if (computerId === undefined || !name.trim()) return
      setMutationError(null)
      try {
        await useComputerStore.getState().renameComputer(computerId, name)
        const actual = await loadCentral()
        if (actual) toast.success('名称已更新')
      } catch (error) {
        setMutationError(errorMessage(error, '重命名失败'))
        if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
          await loadCentral()
        }
      }
    },
    [computerId, loadCentral],
  )

  const remove = useCallback(async () => {
    if (computerId === undefined) return
    if (!window.confirm('删除这台电脑？中心删除会结束其未完成 Session。')) return
    setMutationError(null)
    try {
      await useComputerStore.getState().deleteComputer(computerId)
      setDeletedCommitted(true)
      setComputer((value) => (value ? { ...value, deletedAt: Date.now() } : value))
    } catch (error) {
      setMutationError(errorMessage(error, '删除失败'))
      if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
        const actual = await loadCentral()
        if (actual?.deletedAt !== null) setDeletedCommitted(true)
      }
    }
  }, [computerId, loadCentral])

  const closeSession = useCallback(
    async (sessionId: number) => {
      if (computerId === undefined) return
      if (!window.confirm('关闭这个会话并释放资源？')) return
      const client = getClient()
      if (!client) return
      setClosingSessionId(sessionId)
      try {
        await client.session.close({ sessionId })
        await refreshComputerHealth(computerId)
      } catch (error) {
        toast.error(errorMessage(error, '关闭会话失败'))
      } finally {
        setClosingSessionId(null)
      }
    },
    [computerId, refreshComputerHealth],
  )

  const retryCentral = useCallback(() => void loadCentral(), [loadCentral])

  const retryRuntime = useCallback(() => {
    if (computerId !== undefined) void fetchRuntimeInfos(computerId, { force: true })
  }, [computerId, fetchRuntimeInfos])

  return {
    computerId,
    computer,
    centralLoading,
    centralError,
    health,
    connectionStatus,
    runtimeInfos,
    runtimeLoading,
    runtimeError,
    daemonBuildTextValue: daemonBuildText(currentDaemonBuild),
    deleted: computer !== null && computer.deletedAt !== null,
    deletedCommitted,
    mutationError,
    lastKnown: Boolean(health?.resource && (health.error || connectionStatus !== 'connected')),
    closingSessionId,
    refreshAll,
    rename,
    remove,
    closeSession,
    retryCentral,
    retryRuntime,
  }
}

export type ComputerDetailController = ReturnType<typeof useComputerDetailData>
