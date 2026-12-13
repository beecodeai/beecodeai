import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Link2,
  Loader2,
  MessageCircle,
  RefreshCw,
  Square,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { APP_ENV, hostDisplayName } from '@/constants/env'
import { useClipboard } from '@/hooks/use-clipboard'
import { useLocalBackupStatus } from '@/hooks/use-local-backup'
import { useLocalRuntimeStatus } from '@/hooks/use-local-runtime'
import { useLocalViewerStatus } from '@/hooks/use-local-viewer'
import { errorText } from '@/lib/sdk'
import { databaseRowView } from '@/lib/server-health-copy'
import { shouldAutoEnterProduct } from '@/pages/local/auto-enter'
import { ensureLocalComputerAccess } from '@/services/local-computer'
import {
  hasLocalRuntime,
  type LocalAddress,
  type LocalServerState,
  type LocalViewerSource,
  localRuntime,
  resolveLocalServerUrl,
} from '@/services/local-runtime'
import { refreshServerHealth, useServerHealthStore } from '@/services/server-health-store'
import { getServerUrl } from '@/services/server-url'
import { AccessibilityGuide, AccessibilityRow } from './accessibility'
import { DaemonModePage } from './daemon-mode'
import {
  BACKUP_ACTIVE_FLAG,
  DataBackupCard,
  DataBackupDialog,
  StartupBackupNotice,
} from './data-backup'
import { DeviceControlSheet } from './device-control-sheet'
import { FileAccessCard } from './file-access-card'
import { ScreenViewer } from './screen-viewer'
import {
  ADDRESS_LABEL,
  AutoStartGuide,
  adbAction,
  adbDescription,
  adbInfo,
  adbSheetMode,
  addressHint,
  Brand,
  browserInfo,
  Card,
  DAEMON_LABEL,
  Dot,
  HeroShell,
  KeepAliveCard,
  KeepAliveGuide,
  Section,
  ServiceRow,
  screenInfo,
} from './shared'
import { usePhantomGuard } from './use-phantom-guard'

function Addresses({ addresses }: { addresses: LocalAddress[] }) {
  const { copy, copied } = useClipboard()
  const [lastCopied, setLastCopied] = useState<string | null>(null)
  if (addresses.length === 0) {
    return (
      <div className="px-4 py-4">
        <p className="text-[17px] leading-6 text-foreground">仅本机可用</p>
        <p className="mt-0.5 text-[14px] leading-5 text-muted-foreground">
          接入局域网或私有网络后，其他设备才能连接
        </p>
      </div>
    )
  }
  return (
    <>
      {addresses.map((address) => (
        <div key={address.url} className="flex items-start gap-3 px-4 py-3.5">
          <div className="min-w-0 flex-1">
            <p className="text-scroll font-mono text-[15px] leading-5 text-foreground">
              {address.url}
            </p>
            {addresses.length > 1 || addressHint(address.type) ? (
              <p className="mt-0.5 text-[14px] leading-5 text-muted-foreground">
                {ADDRESS_LABEL[address.type]}
                {addressHint(address.type)}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            aria-label={`复制 ${address.url}`}
            className="flex size-11 shrink-0 items-center justify-center rounded-md text-primary hover:bg-muted"
            onClick={() => {
              setLastCopied(address.url)
              void copy(address.url)
            }}
          >
            {copied && lastCopied === address.url ? <Check size={18} /> : <Copy size={18} />}
          </button>
        </div>
      ))}
      <p className="px-4 py-3 text-[14px] leading-5 text-muted-foreground">
        在电脑或其他设备上打开这个地址
      </p>
    </>
  )
}

export function LocalPage({ standalone = false }: { standalone?: boolean }) {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const local = hasLocalRuntime()
  const { status, error, refresh } = useLocalRuntimeStatus(local)
  // 接入模式由 DaemonModePage 自己读画面状态；本机服务没在跑时不读，入口也不显示。
  const viewer = useLocalViewerStatus(
    local && status?.mode !== 'daemon' && status?.server.state === 'running',
  )
  const backup = useLocalBackupStatus(local)
  const [backupOpen, setBackupOpen] = useState(false)
  const [viewerSource, setViewerSource] = useState<LocalViewerSource | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [accessibilityOpen, setAccessibilityOpen] = useState(false)
  const [keepAliveOpen, setKeepAliveOpen] = useState(false)
  const [autoStartGuideOpen, setAutoStartGuideOpen] = useState(false)
  const retryAfterRestartRef = useRef(false)
  const autoEnterRef = useRef(false)
  const [refreshing, setRefreshing] = useState(false)

  const server = status?.server
  const daemon = status?.daemon
  const adb = status?.adb
  const adbState = adb?.state ?? 'not_ready'
  const adbPresent = adb !== undefined
  const serverState = server?.state
  const daemonState = daemon?.state
  // 读不到本机状态（IPC 的 ServiceUnavailable）说明宿主进程已经不在，上一次读到的 state 只是旧值。
  // 这时按「未运行」展示：还给用户启动入口，也不再断言「服务在运行」——服务进程被杀掉时那句话是假的。
  const state: LocalServerState = error ? 'idle' : (server?.state ?? 'idle')
  const detail = server?.detail ?? ''
  // 数据库行读真实状态：进程级事实（原生 watcher）优先，其次 health 的结论。
  const health = useServerHealthStore((store) => store.health)
  const healthFailing = useServerHealthStore((store) => store.failing)
  const databaseView = databaseRowView({
    health,
    processState: server?.database,
  })
  // 「服务在运行，但这台手机打不开它」只用于真的连不上；数据库挂着时服务仍然是通的，
  // 要给五星卡（数据库那行会说清楚），不能把人挡在「连不上」的失败屏里。
  const unreachableNow =
    state === 'running' && (healthFailing || (runtime.status === 'error' && !health))

  /**
   * 启停是异步的：startServer 返回只代表意图递到了原生，状态还没变。
   * 等状态真的离开原值再刷新一次，否则页面会停在旧状态（start 后仍显示首屏）。
   */
  const waitForStateChange = useCallback(async (before: LocalServerState) => {
    const deadline = Date.now() + 15_000
    while (Date.now() < deadline) {
      const next = await localRuntime.status().catch(() => null)
      const state = next?.server.state
      if (state && state !== before && state !== 'idle') return
      await new Promise((resolve) => setTimeout(resolve, 400))
    }
  }, [])

  /**
   * 连接也在原生动：enableAdb/refreshAdb 返回时 adb 还没连上，读一次只能拿到旧状态。
   * 开启/检测后等到真的连上；连不上最多等 12 秒，按钮恢复可点、状态如实显示。
   */
  const waitForAdbConnected = useCallback(async () => {
    const deadline = Date.now() + 12_000
    while (Date.now() < deadline) {
      const next = await localRuntime.status().catch(() => null)
      // 卡片跟着刷：转圈期间也能看到真实状态，不是一直停在旧值。
      void refresh()
      if (next?.adb.state === 'connected') return
      await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }, [refresh])

  /**
   * 页面可见时按 adb 状态读状态（只读）：未连接 2s、已连接 30s。
   * getStatus 只读，轮询不会驱动 checkState；后台连上后卡片自己更新。
   */
  useEffect(() => {
    if (!local || serverState === 'installing') return
    const running = serverState === 'running' || daemonState === 'running'
    if (!running || !adbPresent) return
    const delay = adbState === 'connected' ? 30_000 : 2_000
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, delay)
    return () => clearInterval(timer)
  }, [local, adbPresent, adbState, serverState, daemonState, refresh])

  const runAction = useCallback(
    async (name: string, action: () => Promise<void>) => {
      if (busy) return
      setBusy(name)
      setActionError(null)
      try {
        await action()
        refresh()
        void viewer.refresh()
      } catch (cause) {
        setActionError(errorText(cause))
      } finally {
        setBusy(null)
      }
    },
    [busy, refresh, viewer.refresh],
  )

  const start = useCallback(() => {
    void runAction('start', async () => {
      const before = (await localRuntime.status().catch(() => null))?.server.state ?? 'idle'
      await localRuntime.startServer()
      await waitForStateChange(before)
      // 启动成功后原生会清掉上次导出的「服务未启动」提示，这里同步一次状态。
      await backup.refresh()
    })
  }, [runAction, waitForStateChange, backup])

  // 导出中重新进入页面 / WebView 被重建：接回全屏进度；本次发起的导出完成/失败也接回结果。
  useEffect(() => {
    const backupState = backup.status?.state
    if (!backupState) return
    if (backupState === 'running') {
      setBackupOpen(true)
      return
    }
    const active = localStorage.getItem(BACKUP_ACTIVE_FLAG) === '1'
    if (active && (backupState === 'done' || backupState === 'failed')) {
      setBackupOpen(true)
      return
    }
    // 状态回到 idle 就说明这次导出已经结束（含进程被杀后重新读到 idle），标记不再有意义。
    if (backupState === 'idle') {
      localStorage.removeItem(BACKUP_ACTIVE_FLAG)
    }
  }, [backup.status?.state])

  const closeBackup = useCallback(() => {
    localStorage.removeItem(BACKUP_ACTIVE_FLAG)
    setBackupOpen(false)
    void backup.refresh()
    // 导出会停掉再拉起本机服务，页面在弹层后面不会收到这次状态变化，关掉弹层时补读一次。
    void refresh()
  }, [backup, refresh])

  const stop = useCallback(() => {
    void runAction('stop', async () => {
      // 用户明确停止：同时关掉开机自启，避免下次重启又自己起来。
      await localRuntime.setAutoStart(false)
      await localRuntime.stopServer()
    })
  }, [runAction])

  const setAutoStart = useCallback(
    (enabled: boolean) => {
      void runAction('autoStart', async () => {
        await localRuntime.setAutoStart(enabled)
        setAutoStartGuideOpen(enabled)
      })
    },
    [runAction],
  )

  const restart = useCallback(() => {
    retryAfterRestartRef.current = true
    void runAction('restart', async () => {
      const before = (await localRuntime.status().catch(() => null))?.server.state ?? 'idle'
      await localRuntime.stopServer()
      await localRuntime.startServer()
      await waitForStateChange(before)
    })
  }, [runAction, waitForStateChange])

  const setDeviceControl = useCallback(
    (enabled: boolean) => {
      void runAction('adb', async () => {
        if (enabled) {
          await localRuntime.enableAdb()
          toast.success('设备控制已开启')
          await waitForAdbConnected()
          return
        }
        await localRuntime.disableAdb()
        toast.success('设备控制已关闭')
      })
    },
    [runAction, waitForAdbConnected],
  )

  /** 卡片唯一动作：两个入口共用 adbAction 的标签；需要配对的都进同一个弹层。 */
  const deviceControl = useCallback(() => {
    if (busy) return
    if (adbState === 'connected') {
      setDeviceControl(false)
      return
    }
    if (adbState === 'disabled') {
      setDeviceControl(true)
      return
    }
    if (
      adbState === 'off' ||
      adbState === 'waiting_pair' ||
      adbState === 'needs_pair' ||
      adbState === 'disconnected'
    ) {
      setDeviceOpen(true)
    }
  }, [adbState, busy, setDeviceControl])

  const phantomGuard = usePhantomGuard({
    // 原生侧没这个字段时按「不可写」处理：WebView 与原生可以分别升级，不能因此白屏。
    writable: status?.phantomGuard?.writable ?? false,
    onNeedChannel: deviceControl,
    run: (action) => {
      void runAction('phantomGuard', action)
    },
  })

  const openBatterySettings = useCallback(() => {
    // 先收起引导层，返回 App 时直接看到卡片状态刷新。
    setKeepAliveOpen(false)
    void localRuntime.openBatterySettings().catch((cause) => {
      setActionError(errorText(cause))
    })
  }, [])

  const openAutoStartSettings = useCallback(() => {
    // 先收起引导层；系统页返回后页面会重新读状态，开关保持已开启。
    setAutoStartGuideOpen(false)
    void localRuntime.openAutoStartSettings().catch((cause) => {
      setActionError(errorText(cause))
    })
  }, [])

  // 刷新要有反馈：按钮转圈，成功/失败都给提示。
  const refreshWithFeedback = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      const refreshed = await refresh()
      void viewer.refresh()
      if (refreshed) toast.success('已刷新')
      else toast.error('刷新失败，请重试')
    } finally {
      setRefreshing(false)
    }
  }, [refresh, refreshing, viewer.refresh])

  /** 重启单个子进程：命令回来时数据库/搜索已经就绪，接入器已回到启动中或已接入。 */
  const restartComponent = useCallback(
    (component: 'database' | 'search' | 'daemon') => {
      void runAction(component, async () => {
        await localRuntime.restartComponent(component)
        // 命令回来时组件已经就绪：立刻重取健康结论，别让这一行还按重启前的那次结论渲染。
        await refreshServerHealth()
      })
    },
    [runAction],
  )

  const reconnectDaemon = useCallback(() => {
    void runAction('daemon', async () => {
      const url = getServerUrl()
      if (url) await ensureLocalComputerAccess(url)
    })
  }, [runAction])

  // 开机就是本机页：服务起来后自动进业务（设置管理员密码 / 登录 / 任务）。
  // 从「我的 → 本机」进来只是看状态，不把人弹走。
  useEffect(() => {
    if (state !== 'running') {
      autoEnterRef.current = false
      return
    }
    if (autoEnterRef.current) return
    const loopbackUrl = server ? resolveLocalServerUrl(server) : null
    const enter = shouldAutoEnterProduct({
      standalone,
      runtimeStatus: runtime.status,
      serverState: state,
      health,
      healthFailing,
      loopbackUrl,
    })
    if (!enter || !loopbackUrl) return
    autoEnterRef.current = true
    runtime.handleSetupComplete(loopbackUrl, server?.bootstrapCode ?? undefined)
  }, [
    standalone,
    state,
    runtime,
    server,
    server?.loopbackUrl,
    server?.bootstrapCode,
    health,
    healthFailing,
  ])

  // 「重启服务」起来之后重新连一次：这条路和 standalone 无关（从「我的 → 本机」进来也会卡在连不上）。
  useEffect(() => {
    if (state !== 'running' || !retryAfterRestartRef.current) return
    retryAfterRestartRef.current = false
    runtime.retry()
  }, [state, runtime])

  const header = standalone ? null : (
    <PageHeader
      title="本机"
      backButton
      className="[&_h1]:text-[22px]"
      rightAction={
        <Button
          variant="ghost"
          size="icon"
          aria-label="刷新"
          disabled={busy !== null || refreshing}
          onClick={() => void refreshWithFeedback()}
        >
          {refreshing ? <Loader2 className="size-[18px] animate-spin" /> : <RefreshCw size={18} />}
        </Button>
      }
    />
  )

  if (status?.mode === 'daemon' && status.daemon.state !== 'unconfigured') {
    return <DaemonModePage status={status} refresh={refresh} />
  }

  if (!status) {
    return (
      <PageLayout className="bg-muted">
        {header}
        <div className="flex flex-1 items-center justify-center">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      </PageLayout>
    )
  }

  const alert = (
    <>
      {error ? (
        <p className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
          读取本机状态失败：{error}
        </p>
      ) : null}
      {actionError ? (
        <p className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {actionError}
        </p>
      ) : null}
    </>
  )

  if (state === 'installing') {
    const cancelling = detail === '正在取消…'
    return (
      <PageLayout className="bg-background">
        {header}
        <HeroShell>
          <Brand />
          <h1 className="mt-4 text-[22px] font-bold leading-[31px] text-foreground">正在启动</h1>
          <p className="mt-7 text-[14px] leading-6 text-muted-foreground">
            {detail || '正在启动…'}
          </p>
          {server?.installed ? null : (
            <p className="mt-1 text-[14px] leading-[22px] text-muted-foreground">
              首次启动会久一点
            </p>
          )}
          <div className="relative mt-7 h-1 w-[240px] overflow-hidden rounded-full bg-muted">
            <div className="absolute inset-y-0 animate-indeterminate-bar rounded-full bg-primary/60" />
          </div>
          <Button
            variant="secondary"
            size="lg"
            className="mt-[72px] w-full max-w-[300px] gap-1.5"
            disabled={busy !== null || cancelling}
            onClick={stop}
          >
            {cancelling ? (
              <>
                <Loader2 className="size-4 animate-spin" />
                正在取消…
              </>
            ) : (
              '取消'
            )}
          </Button>
        </HeroShell>
        {alert}
      </PageLayout>
    )
  }

  if (state === 'failed' || unreachableNow) {
    const unreachable = state === 'running'
    const message = unreachable ? '服务在运行，但这台手机打不开它。' : detail || '启动时出现异常'
    return (
      <PageLayout className="bg-background">
        {header}
        <div
          className="flex flex-1 flex-col items-center justify-center overflow-auto px-6 text-center"
          style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
        >
          {alert}
          <div className="flex size-[76px] items-center justify-center rounded-[20px] bg-destructive/10">
            <AlertTriangle size={34} className="text-destructive" />
          </div>
          <h1 className="mt-4 text-[22px] font-bold leading-[31px] text-foreground">
            {unreachable ? '连不上本机服务' : '启动失败'}
          </h1>
          <p className="mt-4 max-w-[320px] text-[15px] leading-[25px] text-foreground">{message}</p>
          <div className="mt-8 w-full max-w-[300px] space-y-3">
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              disabled={busy !== null}
              onClick={unreachable ? restart : start}
            >
              {busy !== null ? (
                <Loader2 className="size-4 animate-spin" />
              ) : unreachable ? (
                '重启服务'
              ) : (
                '重试'
              )}
            </Button>
            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              onClick={() => navigate('/diagnostics')}
            >
              查看运行日志
            </Button>
          </div>
          <button
            type="button"
            className="mt-8 flex items-center gap-2 text-sm text-primary"
            onClick={() => navigate('/help')}
          >
            <MessageCircle size={18} />
            遇到问题？帮助中心
          </button>
        </div>
      </PageLayout>
    )
  }

  if (state === 'running') {
    const daemonInfo = DAEMON_LABEL[daemon?.state ?? 'unconfigured']
    const info = adbInfo(adbState)
    const screenText = screenInfo(viewer.status?.screenState ?? 'off', adbState, 'server')
    const browserText = browserInfo(viewer.status?.browserState ?? 'idle')
    const adbBusy = busy === 'adb'
    const actionLabel = adbAction(adbState)
    return (
      <>
        <PageLayout className="bg-muted">
          {header}
          <main
            className="flex-1 space-y-6 overflow-auto p-4"
            style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
          >
            {alert}

            <Section title="本机服务">
              <Card>
                <ServiceRow
                  label="运行状态"
                  action={
                    <Button
                      variant="primary"
                      className="gap-1.5"
                      disabled={busy !== null}
                      onClick={stop}
                    >
                      {busy === 'stop' ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <>
                          <Square size={11} fill="currentColor" />
                          停止
                        </>
                      )}
                    </Button>
                  }
                >
                  <Dot tone="ok" />
                  <span className="text-[14px] leading-5 text-muted-foreground">运行中</span>
                </ServiceRow>
                <ServiceRow
                  label="数据库"
                  action={
                    // 只有真的坏了才给入口：warn 是「状态读取中 / 初始化中」，那是启动过程中的正常中间态。
                    databaseView.tone === 'bad' || busy === 'database' ? (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => restartComponent('database')}
                      >
                        {busy === 'database' ? <Loader2 className="size-4 animate-spin" /> : '重启'}
                      </Button>
                    ) : undefined
                  }
                >
                  <Dot tone={databaseView.tone} />
                  <span className="text-[14px] leading-5 text-muted-foreground">
                    {busy === 'database' ? '重启中' : databaseView.label}
                  </span>
                </ServiceRow>
                <ServiceRow
                  label="搜索"
                  action={
                    server?.search !== 'ok' || busy === 'search' ? (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => restartComponent('search')}
                      >
                        {busy === 'search' ? <Loader2 className="size-4 animate-spin" /> : '重启'}
                      </Button>
                    ) : undefined
                  }
                >
                  <Dot tone={server?.search === 'ok' ? 'ok' : 'warn'} />
                  <span className="text-[14px] leading-5 text-muted-foreground">
                    {busy === 'search' ? '重启中' : server?.search === 'ok' ? '可用' : '不可用'}
                  </span>
                </ServiceRow>
                <ServiceRow
                  label="接入器"
                  action={
                    daemon?.state === 'unconfigured' ? (
                      // 没有配置码时没有可重启的东西，只能重新接入（下发一次安装配置）。
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={reconnectDaemon}
                      >
                        {busy === 'daemon' ? (
                          <Loader2 className="size-4 animate-spin" />
                        ) : (
                          '重新接入'
                        )}
                      </Button>
                    ) : daemon?.state === 'starting' ? (
                      <Loader2 className="size-4 animate-spin text-muted-foreground" />
                    ) : daemon?.state === 'stopped' ? (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => restartComponent('daemon')}
                      >
                        {busy === 'daemon' ? <Loader2 className="size-4 animate-spin" /> : '重启'}
                      </Button>
                    ) : null
                  }
                >
                  {/* 异常时只说原因，不再压一行「未接入」：状态词只有没有具体原因时才用。
                      原因由原生给（异常退出 / 启动失败：… / 正在接入服务器…），行标签已经说明对象。
                      只有「接入中」这一种正常中间态保留两行：状态词 + 正在做什么。 */}
                  {daemon?.state === 'starting' && daemon?.detail ? (
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <div className="flex items-center gap-1.5">
                        <Dot tone={daemonInfo.tone} />
                        <span className="text-[14px] leading-5 text-muted-foreground">
                          {daemonInfo.label}
                        </span>
                      </div>
                      <span className="text-[13px] leading-5 text-muted-foreground/80">
                        {daemon.detail}
                      </span>
                    </div>
                  ) : (
                    <>
                      <Dot tone={daemonInfo.tone} />
                      <span className="text-[14px] leading-5 text-muted-foreground">
                        {daemon?.state === 'running'
                          ? daemonInfo.label
                          : daemon?.detail || daemonInfo.label}
                      </span>
                    </>
                  )}
                </ServiceRow>
                <ServiceRow label="版本">
                  <span className="text-scroll max-w-[220px] font-mono text-xs text-foreground">
                    {status.version}
                  </span>
                </ServiceRow>
              </Card>
            </Section>

            <Section title="访问地址">
              <Card>
                <Addresses addresses={server?.addresses ?? []} />
                {server?.port && server?.preferredPort && server.port !== server.preferredPort ? (
                  <p className="border-t border-border px-4 py-3 text-[14px] leading-5 text-muted-foreground">
                    端口 {server.preferredPort} 被占用，已改用 {server.port}
                  </p>
                ) : null}
              </Card>
            </Section>

            <KeepAliveCard
              mode="server"
              batteryIgnoring={status.battery.ignoring}
              autoStart={status.autoStart}
              busy={busy !== null}
              phantomGuard={status.phantomGuard ?? { enabled: false, writable: false }}
              phantomGuardBusy={busy === 'phantomGuard'}
              adbState={adbState}
              paired={adb?.paired ?? false}
              // 这张卡只在服务运行中渲染（本页 state === 'running' 才走到这里）。
              serviceRunning
              onOpenGuide={() => setKeepAliveOpen(true)}
              onAutoStartChange={setAutoStart}
              onPhantomGuardChange={phantomGuard.toggle}
            />

            <Section title="设备控制">
              <Card>
                <div className="px-4 py-4">
                  <div className="flex items-center gap-3">
                    <p className="shrink-0 text-[17px] leading-6 text-foreground">ADB 无线调试</p>
                    <span className="flex items-center gap-1.5">
                      <Dot tone={info.tone} />
                      <span className="text-[14px] leading-5 text-muted-foreground">
                        {info.label}
                      </span>
                    </span>
                    <div className="ml-auto shrink-0">
                      {actionLabel ? (
                        <Button
                          variant="secondary"
                          disabled={busy !== null}
                          onClick={deviceControl}
                        >
                          {adbBusy ? <Loader2 className="size-4 animate-spin" /> : actionLabel}
                        </Button>
                      ) : adbState === 'searching' ? (
                        <Loader2 className="size-4 animate-spin text-muted-foreground" />
                      ) : null}
                    </div>
                  </div>
                  <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                    {adbDescription(adbState, 'server', adb?.paired ?? false)}
                  </p>
                </div>

                <div className="px-4 py-4">
                  <div className="flex items-center gap-3">
                    <p className="shrink-0 text-[17px] leading-6 text-foreground">虚拟屏幕</p>
                    <span className="flex items-center gap-1.5">
                      <Dot tone={screenText.tone} />
                      <span className="text-[14px] leading-5 text-muted-foreground">
                        {screenText.label}
                      </span>
                    </span>
                    <div className="ml-auto shrink-0">
                      <Button variant="secondary" onClick={() => setViewerSource('screen')}>
                        查看屏幕
                      </Button>
                    </div>
                  </div>
                  <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                    {screenText.description}
                  </p>
                </div>

                <AccessibilityRow
                  status={status.accessibility}
                  onOpenGuide={() => setAccessibilityOpen(true)}
                />
              </Card>
            </Section>

            <Section title="浏览器控制">
              <Card>
                <div className="px-4 py-4">
                  <div className="flex items-center gap-3">
                    <span className="flex items-center gap-1.5">
                      <Dot tone={browserText.tone} />
                      <span className="text-[14px] leading-5 text-muted-foreground">
                        {browserText.label}
                      </span>
                    </span>
                    <div className="ml-auto shrink-0">
                      <Button variant="secondary" onClick={() => setViewerSource('browser')}>
                        查看画面
                      </Button>
                    </div>
                  </div>
                  <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                    {browserText.description}
                  </p>
                </div>
              </Card>
            </Section>

            <FileAccessCard
              state={status.storage.state}
              onChanged={() => {
                void refresh()
              }}
            />

            <Section title="数据备份">
              <DataBackupCard onExport={() => setBackupOpen(true)} />
            </Section>

            <Section title="运行日志">
              <Card>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-4 px-4 py-4 text-left hover:bg-muted/50"
                  onClick={() => navigate('/diagnostics')}
                >
                  <span>
                    <span className="block text-[17px] leading-6 text-foreground">运行日志</span>
                    <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
                      出问题时，查看并导出诊断日志
                    </span>
                  </span>
                  <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
                </button>
              </Card>
            </Section>
          </main>
          <KeepAliveGuide
            open={keepAliveOpen}
            onOpenChange={setKeepAliveOpen}
            onOpenSettings={openBatterySettings}
            description="锁屏时，任务不停、其他设备照常连。"
          />
          <AutoStartGuide
            open={autoStartGuideOpen}
            onOpenChange={setAutoStartGuideOpen}
            platform={status.autoStartPlatform}
            onOpenSettings={openAutoStartSettings}
          />
          <AccessibilityGuide
            open={accessibilityOpen}
            onOpenChange={setAccessibilityOpen}
            status={status.accessibility}
            onOpenSettings={() => {
              void localRuntime.openAccessibilitySettings().catch((cause) => {
                toast.error(errorText(cause))
              })
            }}
          />
          <DeviceControlSheet
            open={deviceOpen}
            mode={adbSheetMode(adbState)}
            adb={adb ? { state: adb.state, detail: adb.detail } : null}
            onClose={() => {
              setDeviceOpen(false)
              // 引导关掉时通道还没连上：这次切换作废，别等以后连上再替用户执行。
              if (adbState !== 'connected') phantomGuard.cancel()
              refresh()
            }}
          />
        </PageLayout>
        {viewerSource ? (
          <ScreenViewer
            source={viewerSource}
            deviceControl={adbState}
            onClose={() => setViewerSource(null)}
          />
        ) : null}
        <DataBackupDialog
          open={backupOpen}
          onClose={closeBackup}
          status={backup.status}
          refresh={backup.refresh}
        />
      </>
    )
  }

  return (
    <>
      <PageLayout className="bg-background">
        {header}
        <HeroShell>
          <Brand />
          <h1 className="mt-4 text-[22px] font-bold leading-[31px] text-foreground">
            {hostDisplayName(APP_ENV)}
          </h1>
          <p className="mt-4 max-w-[310px] text-[15px] leading-[25px] text-muted-foreground">
            服务就在这台手机上，数据也保存在本机
            <br />
            启动后就能使用艺爪编程，其他设备也能连
          </p>
          <StartupBackupNotice lastResult={backup.status?.lastResult ?? null} />
          <Button
            variant="primary"
            size="lg"
            className="mt-11 w-full max-w-[300px]"
            disabled={busy !== null}
            onClick={start}
          >
            {busy === 'start' ? <Loader2 className="size-4 animate-spin" /> : '启动服务'}
          </Button>
          <button
            type="button"
            className="mt-8 flex items-center gap-2 text-sm text-primary"
            onClick={() => navigate('/help')}
          >
            <MessageCircle size={18} />
            遇到问题？帮助中心
          </button>
          <button
            type="button"
            className="mt-auto flex items-center gap-2 pb-12 pt-10 text-[17px] text-primary"
            onClick={() => navigate('/local/connect')}
          >
            <Link2 size={20} />
            接入已有服务器
          </button>
        </HeroShell>
        {alert}
      </PageLayout>
      <DataBackupDialog
        open={backupOpen}
        onClose={closeBackup}
        status={backup.status}
        refresh={backup.refresh}
      />
    </>
  )
}
