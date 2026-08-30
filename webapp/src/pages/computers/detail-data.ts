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
import { useAgentStore } from '@/services/agent-store'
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
  if (code === 'RuntimeUnavailable') return '编程工具信息当前不可用'
  if (code === 'OutcomeUnknown' || code === 'Timeout') {
    return '操作结果未知，已重新检查电脑状态，请确认后再操作'
  }
  // 原始错误可能含内部术语或英文原文，不上主界面；以 Error 实体作为首参
  // 记录，让全局诊断拦截器走 reportError 完整保留 message 与调用栈
  console.error(error)
  return fallback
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

/**
 * 中心事实按 computerId 打标签隔离：路由切换到另一台电脑的瞬间，
 * 上一台的实体与错误立即失效（回退为按 store 缓存/加载态展示），
 * 避免同一路由先后渲染两台电脑或对旧实体继续操作。
 */
interface CentralState {
  computerId: number | undefined
  loading: boolean
  computer: Computer | null
  error: string | null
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
  mutationError: string | null
  lastKnown: boolean
  closingSessionId: number | null
  refreshAll(): Promise<void>
  rename(name: string): Promise<void>
  /** Server 确认删除提交后返回 true（含未知结果回读确认）；失败返回 false */
  remove(): Promise<boolean>
  closeSession(sessionId: number): Promise<void>
  installRuntime(runtimeType: string): Promise<void>
}

export function useComputerDetailData(computerId: number | undefined) {
  const affectedAgentCount = useAgentStore((state) =>
    computerId === undefined
      ? 0
      : state.agents.filter((agent) => agent.computerId === computerId).length,
  )
  const existing = useComputerStore((state) =>
    computerId === undefined ? undefined : state.computers.find((item) => item.id === computerId),
  )
  const health = useComputerStore((state) =>
    computerId === undefined ? undefined : state.healthByComputerId[computerId],
  )
  const refreshComputerHealth = useComputerStore((state) => state.refreshComputerHealth)
  const [central, setCentral] = useState<CentralState>(() => ({
    computerId,
    loading: !existing,
    computer: existing ?? null,
    error: null,
  }))
  // ID 切换瞬间旧标签状态立即失效，防止渲染上一台电脑
  const currentCentral: CentralState =
    central.computerId === computerId
      ? central
      : { computerId, loading: !existing, computer: existing ?? null, error: null }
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
  const markRuntimeInstalling = useRuntimeInfoStore((state) => state.markInstalling)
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
    // 只保留同一台电脑的旧实体；跨 ID 一律从空白/加载态开始
    setCentral((prev) => ({
      computerId: requestedComputerId,
      loading: true,
      computer: prev.computerId === requestedComputerId ? prev.computer : null,
      error: null,
    }))
    try {
      const value = await client.computer.get({ id: requestedComputerId })
      if (currentComputerId.current !== requestedComputerId) return null
      setCentral({
        computerId: requestedComputerId,
        loading: false,
        computer: value,
        error: null,
      })
      return value
    } catch (error) {
      if (currentComputerId.current !== requestedComputerId) return null
      if (isSdkError(error) && error.code === 'ComputerNotFound') {
        setCentral({
          computerId: requestedComputerId,
          loading: false,
          computer: null,
          error: '电脑不存在',
        })
      } else {
        // 非确认性失败：仅保留本机旧数据，绝不能带着别的电脑的实体继续渲染
        setCentral((prev) => ({
          computerId: requestedComputerId,
          loading: false,
          computer: prev.computerId === requestedComputerId ? prev.computer : null,
          error: errorMessage(error, '电脑信息暂时不可用'),
        }))
      }
      return null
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

  useEffect(() => {
    if (computerId === undefined || !runtimeInfos?.some((item) => item.installing)) return
    const timer = window.setInterval(
      () => void fetchRuntimeInfos(computerId, { force: true }),
      2_000,
    )
    return () => window.clearInterval(timer)
  }, [computerId, fetchRuntimeInfos, runtimeInfos])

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

  /** Server 确认删除提交后返回 true；页面据此跳回列表，失败留在详情页 */
  const remove = useCallback(async (): Promise<boolean> => {
    if (computerId === undefined) return false
    const requestedComputerId = computerId
    if (
      !window.confirm(
        `删除这台电脑？将结束未完成 Session，并删除这台电脑上的 ${affectedAgentCount} 个 Agent。历史记录和记忆池会保留；如需保留 Agent 配置，请先复制到其他电脑。`,
      )
    )
      return false
    setMutationError(null)
    try {
      await useComputerStore.getState().deleteComputer(requestedComputerId)
      setCentral((prev) =>
        prev.computerId === requestedComputerId && prev.computer
          ? { ...prev, computer: { ...prev.computer, deletedAt: Date.now() } }
          : prev,
      )
      toast.success('删除已提交')
      return true
    } catch (error) {
      setMutationError(errorMessage(error, '删除失败'))
      if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
        const actual = await loadCentral()
        // 必须拿到"已删除"的中心事实证明才允许 committed；回读无结果
        // （null）或实体未删除都留在详情页，不能把无法确认当成成功
        if (actual !== null && actual.deletedAt !== null) {
          toast.success('删除已提交')
          return true
        }
      }
      return false
    }
  }, [affectedAgentCount, computerId, loadCentral])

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

  const installRuntime = useCallback(
    async (runtimeType: string) => {
      if (computerId === undefined) return
      const client = getClient()
      if (!client) return
      markRuntimeInstalling(computerId, runtimeType)
      try {
        await client.computer.runtimeInstall({ computerId, runtimeType })
      } catch (error) {
        toast.error(errorMessage(error, '无法开始安装'))
      } finally {
        await fetchRuntimeInfos(computerId, { force: true })
      }
    },
    [computerId, fetchRuntimeInfos, markRuntimeInstalling],
  )

  const retryCentral = useCallback(() => void loadCentral(), [loadCentral])

  const retryRuntime = useCallback(() => {
    if (computerId !== undefined) void fetchRuntimeInfos(computerId, { force: true })
  }, [computerId, fetchRuntimeInfos])

  return {
    computerId,
    computer: currentCentral.computer,
    centralLoading: currentCentral.loading,
    centralError: currentCentral.error,
    health,
    connectionStatus,
    runtimeInfos,
    runtimeLoading,
    runtimeError,
    daemonBuildTextValue: daemonBuildText(currentDaemonBuild),
    deleted: currentCentral.computer !== null && currentCentral.computer.deletedAt !== null,
    mutationError,
    lastKnown: Boolean(health?.resource && (health.error || connectionStatus !== 'connected')),
    closingSessionId,
    refreshAll,
    rename,
    remove,
    closeSession,
    installRuntime,
    retryCentral,
    retryRuntime,
  }
}

export type ComputerDetailController = ReturnType<typeof useComputerDetailData>
