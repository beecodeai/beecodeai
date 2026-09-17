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
import type { Computer, ComputerStatus } from '@/lib/schemas/computers-api'
import type { ConnectionStatus } from '@/lib/sdk'
import { isSdkError } from '@/lib/sdk'
import { getClient, onStatus } from '@/services/agent-client'
import { type ComputerHealthEntry, useComputerStore } from '@/services/computer-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

/** 一次升级的推进间隔与总时限：host 每 10s sync，健康门禁约 30s。 */
const UPGRADE_POLL_INTERVAL_MS = 2_500
const UPGRADE_TIMEOUT_MS = 5 * 60 * 1000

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

/** 升级请求被拒时的人话原因；不上技术词。 */
function upgradeErrorMessage(error: unknown): string {
  const code = errorCode(error)
  if (code === 'ComputerNeverInstalled') return '这台电脑还没有安装过，请先完成安装'
  if (code === 'DaemonArtifactMissing') return '升级包缺失，请联系管理员'
  if (code === 'ComputerNotFound') return '电脑不存在'
  if (code === 'ComputerOffline') return '电脑离线，指令会在它上线后自动执行'
  console.error(error)
  return '升级失败，请重试'
}

/** 服务端 / host 上报的失败原因摘要；不展示原始技术文案。 */
export function upgradeFailureSummary(lastError: string | null | undefined): string {
  if (lastError && /artifact/i.test(lastError)) return '升级包缺失，请联系管理员'
  return '请确认电脑在线后重试；持续失败请联系管理员'
}

export function canUpgrade(installedBuildId: string | null, latestBuildId: string | null): boolean {
  return installedBuildId !== null && latestBuildId !== null && installedBuildId !== latestBuildId
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type DaemonStatusState =
  | { computerId: number | undefined; state: 'loading'; status?: never }
  | { computerId: number | undefined; state: 'ready'; status: ComputerStatus }
  | { computerId: number | undefined; state: 'unavailable'; status?: never }

/** 本页发起的一次升级的状态机；服务端 syncStatus 是 reopened 后的权威来源。 */
export type UpgradePhase = 'idle' | 'pending' | 'done' | 'failed' | 'timeout'
export interface UpgradeState {
  phase: UpgradePhase
  target: string | null
  message: string | null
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
  daemonStatus: ComputerStatus | null
  daemonStatusLoading: boolean
  daemonStatusUnavailable: boolean
  daemonCurrentBuildId: string | null
  upgrade: UpgradeState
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
  /** 置目标并轮询到终态；buildId 为空时用最新版本 */
  startUpgrade(buildId: string): Promise<void>
  resetUpgrade(): void
}

export function useComputerDetailData(computerId: number | undefined) {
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
  const [daemonStatus, setDaemonStatus] = useState<DaemonStatusState>({
    computerId,
    state: 'loading',
  })
  const currentDaemonStatus: DaemonStatusState =
    daemonStatus.computerId === computerId ? daemonStatus : { computerId, state: 'loading' }
  const [upgrade, setUpgrade] = useState<UpgradeState>({
    phase: 'idle',
    target: null,
    message: null,
  })
  const upgradeInFlight = useRef(false)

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
      setDaemonStatus({ computerId: requestedComputerId, state: 'loading' })
      await Promise.all([
        refreshComputerHealth(requestedComputerId),
        fetchRuntimeInfos(requestedComputerId, { force: forceRuntime }),
        client
          ? client.computer
              .status({ id: requestedComputerId })
              .then((status) => {
                if (isCurrent())
                  setDaemonStatus({
                    computerId: requestedComputerId,
                    state: 'ready',
                    status,
                  })
              })
              .catch(() => {
                if (isCurrent())
                  setDaemonStatus({ computerId: requestedComputerId, state: 'unavailable' })
              })
          : Promise.resolve().then(() => {
              if (isCurrent())
                setDaemonStatus({ computerId: requestedComputerId, state: 'unavailable' })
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
          setDaemonStatus({ computerId: currentComputerId.current, state: 'unavailable' })
        }
      }),
    [],
  )

  useEffect(() => {
    // 路由切到另一台电脑时，上一台的升级状态立即失效
    setUpgrade({ phase: 'idle', target: null, message: null })
    let active = true
    void (async () => {
      const central = await loadCentral()
      if (!active) return
      if (central?.deletedAt === null) await loadRealtime()
      else if (central === null && currentComputerId.current === computerId)
        setDaemonStatus({ computerId, state: 'unavailable' })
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

  const installRuntime = useCallback(
    async (runtimeType: string) => {
      if (computerId === undefined) return
      const client = getClient()
      if (!client) return
      markRuntimeInstalling(computerId, runtimeType)
      try {
        await client.computer.runtimeInstall({ id: computerId, runtimeType })
      } catch (error) {
        toast.error(errorMessage(error, '无法开始安装'))
      } finally {
        await fetchRuntimeInfos(computerId, { force: true })
      }
    },
    [computerId, fetchRuntimeInfos, markRuntimeInstalling],
  )

  const resetUpgrade = useCallback(() => {
    setUpgrade({ phase: 'idle', target: null, message: null })
  }, [])

  /**
   * 置目标后轮询 computer/status 到终态：
   * installedBuildId == target 视为完成；syncStatus == failed 视为失败（服务端已清目标）；
   * 超时不算失败也不再轮询，交由用户刷新查看。daemon 离线时 Server 仍会接受目标。
   */
  const startUpgrade = useCallback(
    async (buildId: string) => {
      if (computerId === undefined || upgradeInFlight.current) return
      const client = getClient()
      if (!client) {
        setUpgrade({ phase: 'failed', target: buildId, message: '未连接 Server' })
        return
      }
      upgradeInFlight.current = true
      setMutationError(null)
      setUpgrade({ phase: 'pending', target: buildId, message: null })
      try {
        try {
          await client.computer.upgradeDaemon({ id: computerId, buildId })
        } catch (error) {
          if (isSdkError(error) && error.code === 'AlreadyUpToDate') {
            await loadRealtime(true)
            setUpgrade({ phase: 'done', target: buildId, message: null })
            return
          }
          const message = upgradeErrorMessage(error)
          setMutationError(message)
          await loadRealtime(true)
          setUpgrade({ phase: 'failed', target: buildId, message })
          return
        }
        const deadline = Date.now() + UPGRADE_TIMEOUT_MS
        while (Date.now() < deadline) {
          await sleep(UPGRADE_POLL_INTERVAL_MS)
          if (currentComputerId.current !== computerId) return
          let status: ComputerStatus
          try {
            status = await client.computer.status({ id: computerId })
          } catch {
            continue
          }
          setDaemonStatus({ computerId, state: 'ready', status })
          if (status.installedBuildId === buildId) {
            setUpgrade({ phase: 'done', target: buildId, message: null })
            return
          }
          if (status.syncStatus === 'failed') {
            setUpgrade({
              phase: 'failed',
              target: buildId,
              message: upgradeFailureSummary(status.lastError),
            })
            return
          }
        }
        await loadRealtime(true)
        setUpgrade({ phase: 'timeout', target: buildId, message: '升级超时，请稍后刷新查看' })
      } finally {
        upgradeInFlight.current = false
      }
    },
    [computerId, loadRealtime],
  )

  const retryCentral = useCallback(() => void loadCentral(), [loadCentral])

  const retryRuntime = useCallback(() => {
    if (computerId !== undefined) void fetchRuntimeInfos(computerId, { force: true })
  }, [computerId, fetchRuntimeInfos])

  const status = currentDaemonStatus.state === 'ready' ? currentDaemonStatus.status : null
  const daemonCurrentBuildId = status
    ? status.online
      ? (status.buildId ?? status.installedBuildId)
      : status.installedBuildId
    : null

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
    daemonStatus: status,
    daemonStatusLoading: currentDaemonStatus.state === 'loading',
    daemonStatusUnavailable: currentDaemonStatus.state === 'unavailable',
    daemonCurrentBuildId,
    upgrade,
    deleted: currentCentral.computer !== null && currentCentral.computer.deletedAt !== null,
    mutationError,
    lastKnown: Boolean(health?.resource && (health.error || connectionStatus !== 'connected')),
    closingSessionId,
    refreshAll,
    rename,
    remove,
    closeSession,
    installRuntime,
    startUpgrade,
    resetUpgrade,
    retryCentral,
    retryRuntime,
  }
}

export type ComputerDetailController = ReturnType<typeof useComputerDetailData>
