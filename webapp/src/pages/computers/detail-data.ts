/**
 * 电脑详情 / 资源监控页共享数据层
 *
 * 两个独立页面各自挂载本 hook（同一时刻只挂载一个），
 * 拿到同一份中心事实、实时资源与操作动作。
 * 错误码一律人话化，未知结果先回读中心事实。
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { Computer, ComputerStatus } from '@/lib/schemas/computers-api'
import type { ConnectionStatus } from '@/lib/sdk'
import { errorText, isSdkError } from '@/lib/sdk'
import { getClient, onStatus } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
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

export function errorMessage(error: unknown): string {
  const code = errorCode(error)
  if (code === 'ComputerOffline') return errorText(error, '电脑离线')
  if (code === 'RuntimeUnavailable') return errorText(error, '编程软件信息当前不可用')
  if (code === 'OutcomeUnknown' || code === 'Timeout') {
    return errorText(error, '操作结果未知，已重新检查电脑状态，请确认后再操作')
  }
  return errorText(error)
}

/** 升级请求被拒时的人话原因；不上技术词。 */
function upgradeErrorMessage(error: unknown): string {
  const code = errorCode(error)
  if (code === 'ComputerNeverInstalled')
    return errorText(error, '这台电脑还没有安装过，请先完成安装')
  if (code === 'DaemonArtifactMissing') return errorText(error, '升级包缺失，请联系管理员')
  if (code === 'ComputerNotFound') return errorText(error, '电脑不存在')
  if (code === 'ComputerOffline') return errorText(error, '电脑离线，指令会在它上线后自动执行')
  return errorText(error)
}

/** 服务端 / host 上报的失败原因摘要；不展示原始技术文案。 */
export function upgradeFailureSummary(lastError: string | null | undefined): string {
  if (lastError && /artifact/i.test(lastError)) return '升级包缺失，请联系管理员'
  return '请确认电脑在线后重试；持续失败请联系管理员'
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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
  const dependencies = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.dependenciesByComputerId[computerId],
  )
  const runtimeLoading = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.loadingByComputerId[computerId],
  )
  const runtimeError = useRuntimeInfoStore((state) =>
    computerId === undefined ? undefined : state.errorByComputerId[computerId],
  )
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)
  const markRuntimeInstalling = useRuntimeInfoStore((state) => state.markInstalling)
  const markDependencyInstalling = useRuntimeInfoStore((state) => state.markDependencyInstalling)
  const [mutationError, setMutationError] = useState<string | null>(null)
  const [closingSessionId, setClosingSessionId] = useState<number | null>(null)
  const [, setClock] = useState(0)
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('disconnected')
  const currentComputerId = useRef(computerId)
  currentComputerId.current = computerId
  const statusByComputerId = useComputerStore((state) => state.statusByComputerId)
  const refreshComputerStatus = useComputerStore((state) => state.refreshComputerStatus)
  const applyComputerStatus = useComputerStore((state) => state.applyComputerStatus)
  const statusEntry = computerId === undefined ? undefined : statusByComputerId[computerId]
  const [upgrade, setUpgrade] = useState<UpgradeState>({
    phase: 'idle',
    target: null,
    message: null,
  })
  const upgradeInFlight = useRef(false)
  const previousDependencyStatus = useRef<string | undefined>(undefined)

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
          error: errorMessage(error),
        }))
      }
      return null
    }
  }, [computerId])

  const loadRealtime = useCallback(
    async (forceRuntime = false) => {
      if (computerId === undefined) return
      await Promise.all([
        refreshComputerHealth(computerId),
        fetchRuntimeInfos(computerId, { force: forceRuntime }),
        refreshComputerStatus(computerId),
      ])
    },
    [computerId, fetchRuntimeInfos, refreshComputerHealth, refreshComputerStatus],
  )

  useEffect(
    () =>
      onStatus((status) => {
        setConnectionStatus(status)
      }),
    [],
  )

  // biome-ignore lint/correctness/useExhaustiveDependencies: computerId 只作路由切换的失效触发器，effect 内不直接消费；删掉会丢「切换电脑后升级状态不重置」的路径。
  useEffect(() => {
    // 路由切到另一台电脑时，上一台的升级状态和依赖 Toast 基线立即失效
    setUpgrade({ phase: 'idle', target: null, message: null })
    previousDependencyStatus.current = undefined
    let active = true
    void (async () => {
      const central = await loadCentral()
      if (!active) return
      if (central?.deletedAt === null) await loadRealtime()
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
    if (
      computerId === undefined ||
      (!runtimeInfos?.some((item) => item.installing) &&
        !dependencies?.some((item) => item.status === 'installing'))
    ) {
      return
    }
    const timer = window.setInterval(
      () => void fetchRuntimeInfos(computerId, { force: true }),
      2_000,
    )
    return () => window.clearInterval(timer)
  }, [computerId, fetchRuntimeInfos, runtimeInfos, dependencies])

  useEffect(() => {
    const dependency = dependencies?.find((item) => item.id === 'git-for-windows')
    const previous = previousDependencyStatus.current
    previousDependencyStatus.current = dependency?.status
    if (previous === 'installing' && dependency?.status === 'ready') {
      toast.success('Git for Windows 已就绪，新建会话后生效')
    }
  }, [dependencies])

  async function refreshAll() {
    const central = await loadCentral()
    if (central?.deletedAt === null) await loadRealtime(true)
  }

  const rename = useCallback(
    async (name: string): Promise<string | null> => {
      if (computerId === undefined || !name.trim()) return '请输入名称'
      try {
        await useComputerStore.getState().renameComputer(computerId, name)
        const actual = await loadCentral()
        if (actual) toast.success('名称已更新')
        return null
      } catch (error) {
        // 重名是预期业务状态，重命名对话框内就地提示
        if (isSdkError(error) && error.code === 'ObjectAlreadyExists') {
          return '已存在同名的电脑，换一个名称再试'
        }
        const message = errorMessage(error)
        if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
          await loadCentral()
        }
        return message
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
      setMutationError(errorMessage(error))
      if (isSdkError(error) && (error.code === 'OutcomeUnknown' || error.code === 'Timeout')) {
        const client = getClient()
        try {
          // 回读成功说明电脑仍在，删除未提交，留在详情页。
          await client?.computer.get({ id: requestedComputerId })
        } catch (reconcileError) {
          // 软删=删除：get 404 即中心已确认删除，才允许 committed。
          if (isSdkError(reconcileError) && reconcileError.code === 'ComputerNotFound') {
            toast.success('删除已提交')
            return true
          }
        }
      }
      return false
    }
  }, [computerId])

  const closeSession = useCallback(
    async (sessionId: number) => {
      if (computerId === undefined) return
      if (!window.confirm('关闭这个对话并释放资源？')) return
      const client = getClient()
      if (!client) return
      setClosingSessionId(sessionId)
      try {
        await client.session.close({ sessionId })
        await refreshComputerHealth(computerId)
      } catch (error) {
        toast.error(errorMessage(error))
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
        toast.error(errorMessage(error))
      } finally {
        await fetchRuntimeInfos(computerId, { force: true })
      }
    },
    [computerId, fetchRuntimeInfos, markRuntimeInstalling],
  )

  const installDependency = useCallback(
    async (dependencyId: 'git-for-windows') => {
      if (computerId === undefined) return
      const client = getClient()
      if (!client) return
      try {
        const result = await client.computer.dependencyInstall({
          id: computerId,
          dependencyId,
        })
        if (result.installing) markDependencyInstalling(computerId, dependencyId)
      } catch (error) {
        toast.error(errorMessage(error))
      } finally {
        await fetchRuntimeInfos(computerId, { force: true })
      }
    },
    [computerId, fetchRuntimeInfos, markDependencyInstalling],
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
        setUpgrade({ phase: 'failed', target: buildId, message: '未连接服务器' })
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
          applyComputerStatus(computerId, status)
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
    [computerId, applyComputerStatus, loadRealtime],
  )

  const retryCentral = useCallback(() => void loadCentral(), [loadCentral])

  const retryRuntime = useCallback(() => {
    if (computerId !== undefined) void fetchRuntimeInfos(computerId, { force: true })
  }, [computerId, fetchRuntimeInfos])

  const connected = connectionStatus === 'connected'
  const status = connected ? (statusEntry?.status ?? null) : null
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
    dependencies,
    runtimeLoading,
    runtimeError,
    daemonStatus: status,
    daemonStatusLoading: connected && (statusEntry === undefined || statusEntry.loading),
    daemonStatusUnavailable:
      !connected || (statusEntry != null && !statusEntry.loading && statusEntry.status == null),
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
    installDependency,
    startUpgrade,
    resetUpgrade,
    retryCentral,
    retryRuntime,
  }
}

export type ComputerDetailController = ReturnType<typeof useComputerDetailData>
