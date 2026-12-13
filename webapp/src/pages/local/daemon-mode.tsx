import { ChevronRight, Copy, Loader2, RefreshCw, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { useClipboard } from '@/hooks/use-clipboard'
import { useLocalViewerStatus } from '@/hooks/use-local-viewer'
import { errorText } from '@/lib/sdk'
import { onForeground } from '@/services/app-lifecycle'
import {
  type LocalRuntimeStatus,
  type LocalViewerSource,
  localRuntime,
} from '@/services/local-runtime'
import { AccessibilityGuide, AccessibilityRow } from './accessibility'
import { DeviceControlSheet } from './device-control-sheet'
import { FileAccessCard } from './file-access-card'
import { ScreenViewer } from './screen-viewer'
import {
  AutoStartGuide,
  adbAction,
  adbDescription,
  adbInfo,
  adbSheetMode,
  browserInfo,
  Card,
  Dot,
  KeepAliveCard,
  KeepAliveGuide,
  Section,
  screenInfo,
  type Tone,
} from './shared'
import { usePhantomGuard } from './use-phantom-guard'

interface DaemonView {
  tone: Tone
  label: string
  title: string
  description: string
  /** 停止态显示启动按钮；其余显示停止。 */
  stopped: boolean
}

/**
 * 接入模式的顶部结论：进程在不在跑 + 服务器能不能看到它，合成一句话。
 *
 * 进程活着不等于在干活：网络断了、凭证失效、电脑在服务器上被删，进程都还在。
 * 「接入中」和「未接入」分开，是因为前者要等、后者要用户退出后重来。
 */
function daemonView(status: LocalRuntimeStatus['daemon']): DaemonView {
  if (status.state === 'stopped' || status.state === 'unconfigured') {
    return {
      tone: 'idle',
      label: '已停止',
      title: '接入器已停止',
      // 自己退出时原生会带原因（例如「接入器已停止」），不要用通用句子盖掉。
      description: status.detail || '启动后，服务器可以继续给这台手机派任务。',
      stopped: true,
    }
  }
  if (status.state === 'starting') {
    return {
      tone: 'warn',
      label: '正在启动',
      title: '正在启动接入器',
      // 原生按真实阶段给 detail（准备运行环境 / 正在接入服务器），不再写死「首次」。
      description: status.detail || '正在准备运行环境…',
      stopped: false,
    }
  }
  switch (status.link) {
    case 'online':
      return {
        tone: 'ok',
        label: '运行中 · 已接入',
        title: '已接入服务器',
        description: '这台手机正在为服务器运行任务。',
        stopped: false,
      }
    case 'connecting':
      return {
        tone: 'warn',
        label: '运行中 · 接入中',
        title: '正在接入服务器',
        description: '正在接入服务器…',
        stopped: false,
      }
    case 'deleted':
      return {
        tone: 'bad',
        label: '运行中 · 未接入',
        title: '电脑已被删除',
        description: status.linkDetail ?? '这台电脑已在服务器上删除，退出后重新添加接入。',
        stopped: false,
      }
    case 'credential':
      return {
        tone: 'bad',
        label: '运行中 · 未接入',
        title: '接入凭证已失效',
        description: status.linkDetail ?? '接入凭证已失效，退出后重新接入。',
        stopped: false,
      }
    case 'superseded':
      return {
        tone: 'warn',
        label: '运行中 · 未接入',
        title: '接入器需要重启',
        description: status.linkDetail ?? '接入器没有接管成功，停止后再启动即可恢复。',
        stopped: false,
      }
    case 'blocked':
      return {
        tone: 'bad',
        label: '运行中 · 未接入',
        title: '连不上服务器',
        description: status.linkDetail ?? '接入器被服务器拒绝，请退出后重新接入。',
        stopped: false,
      }
    case 'unknown':
      // 旧服务端没有自读方法：只说在运行，不给连接结论（提案 §3.8）。
      return {
        tone: 'idle',
        label: '运行中',
        title: '接入器运行中',
        description: '这台手机正在运行接入器。',
        stopped: false,
      }
    default:
      return {
        tone: 'warn',
        label: '运行中 · 未接入',
        title: '未连上服务器',
        description: '检查网络后会自动重连，也可以点右上角刷新重试。',
        stopped: false,
      }
  }
}

function InfoRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid min-h-14 grid-cols-[100px_1fr] items-center gap-3 px-4 py-3.5">
      <p className="text-[17px] leading-6 text-foreground">{label}</p>
      <div className="flex min-w-0 items-center gap-1.5">{children}</div>
    </div>
  )
}

interface DaemonModePageProps {
  status: LocalRuntimeStatus
  refresh: () => Promise<boolean>
}

/**
 * 接入模式的「本机」页：只回答四件事——在不在跑、连没连上、设备能不能被操作、怎么退出。
 *
 * 刷新节拍按状态定：启动中每秒、接入中两秒、已接入三十秒；不可见时不查，停止后不查。
 */
export function DaemonModePage({ status, refresh }: DaemonModePageProps) {
  const navigate = useNavigate()
  const daemon = status.daemon
  const adb = status.adb
  const [busy, setBusy] = useState<string | null>(null)
  const [refreshing, setRefreshing] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [keepAliveOpen, setKeepAliveOpen] = useState(false)
  const [accessibilityOpen, setAccessibilityOpen] = useState(false)
  const [autoStartGuideOpen, setAutoStartGuideOpen] = useState(false)
  const [exitOpen, setExitOpen] = useState(false)
  const [viewerSource, setViewerSource] = useState<LocalViewerSource | null>(null)
  const viewer = useLocalViewerStatus()
  const { copy } = useClipboard()
  const view = daemonView(daemon)

  const runAction = useCallback(
    async (name: string, action: () => Promise<void>) => {
      if (busy) return
      setBusy(name)
      setActionError(null)
      try {
        await action()
      } catch (cause) {
        setActionError(errorText(cause))
      } finally {
        setBusy(null)
      }
    },
    [busy],
  )

  // 定时复查与手动刷新共用：在途时直接跳过，避免服务器不可达时堆请求。
  const inflightRef = useRef(false)
  const daemonStateRef = useRef(daemon.state)
  daemonStateRef.current = daemon.state

  /**
   * 名称和连接结论都要从服务器拿：status 只带缓存。
   *
   * 启动中（装运行环境）还没有接入器进程，查服务端没有意义，只读本地状态。
   * checked 表示服务端这次有没有真的查到；false 时界面不能报「已刷新」。
   */
  const refreshInfo = useCallback(async () => {
    if (inflightRef.current) return null
    inflightRef.current = true
    try {
      let checked = false
      if (daemonStateRef.current !== 'starting') {
        const info = await localRuntime.refreshComputerInfo().catch(() => null)
        checked = info?.checked ?? false
      }
      const refreshed = await refresh()
      // 画面状态和本机状态同一个节拍：屏被打开 / 浏览器启动后，卡片要跟着变。
      void viewer.refresh()
      return { checked, refreshed }
    } finally {
      inflightRef.current = false
    }
  }, [refresh, viewer.refresh])

  const refreshWithFeedback = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      const result = await refreshInfo()
      if (!result?.refreshed) toast.error('刷新失败，请重试')
      else if (daemonStateRef.current !== 'starting' && !result.checked)
        toast.error('刷新失败，请检查网络')
      else toast.success('已刷新')
    } catch (cause) {
      toast.error(errorText(cause))
    } finally {
      setRefreshing(false)
    }
  }, [refreshInfo, refreshing])

  const start = useCallback(() => {
    void runAction('start', async () => {
      await localRuntime.startDaemon()
      await refresh()
    })
  }, [runAction, refresh])

  const stop = useCallback(() => {
    void runAction('stop', async () => {
      // 用户明确停止：同时关掉开机自启，避免下次重启又自己起来。
      await localRuntime.setAutoStart(false)
      await localRuntime.stopDaemon()
      await refreshInfo()
    })
  }, [runAction, refreshInfo])

  const setAutoStart = useCallback(
    (enabled: boolean) => {
      void runAction('autoStart', async () => {
        await localRuntime.setAutoStart(enabled)
        // 开关是受控的（status.autoStart）：写完必须重新读一次状态，否则开关停在旧值。
        // 这里不走 refreshInfo：只关心本机状态，不需要顺带查服务器。
        if (await refresh()) setAutoStartGuideOpen(enabled)
      })
    },
    [runAction, refresh],
  )

  const exitServer = useCallback(() => {
    void runAction('exit', async () => {
      // 退出后回到启动页；开关一并清掉，避免下次重启按旧配置又起来。
      await localRuntime.setAutoStart(false)
      await localRuntime.uninstallDaemon()
      setExitOpen(false)
      await refresh()
      navigate('/local')
    })
  }, [runAction, refresh, navigate])

  const openBatterySettings = useCallback(() => {
    setKeepAliveOpen(false)
    void localRuntime.openBatterySettings().catch((cause) => {
      setActionError(errorText(cause))
    })
  }, [])

  const openAutoStartSettings = useCallback(() => {
    setAutoStartGuideOpen(false)
    void localRuntime.openAutoStartSettings().catch((cause) => {
      setActionError(errorText(cause))
    })
  }, [])

  const deviceControl = useCallback(() => {
    if (busy) return
    if (adb.state === 'connected' || adb.state === 'disabled') {
      const enable = adb.state === 'disabled'
      void runAction('adb', async () => {
        if (enable) {
          await localRuntime.enableAdb()
          toast.success('设备控制已开启')
        } else {
          await localRuntime.disableAdb()
          toast.success('设备控制已关闭')
        }
        await refresh()
      })
      return
    }
    if (
      adb.state === 'off' ||
      adb.state === 'waiting_pair' ||
      adb.state === 'needs_pair' ||
      adb.state === 'disconnected'
    ) {
      setDeviceOpen(true)
    }
  }, [adb.state, busy, runAction, refresh])

  const phantomGuard = usePhantomGuard({
    // 原生侧没这个字段时按「不可写」处理：WebView 与原生可以分别升级，不能因此白屏。
    writable: status?.phantomGuard?.writable ?? false,
    onNeedChannel: deviceControl,
    run: (action) => {
      void runAction('phantomGuard', action)
    },
  })

  // 首次进入、回到前台、以及按状态定的复查节拍：接入中要快，稳定后放慢。
  useEffect(() => {
    void refreshInfo()
    // 回到前台读一次：Capacitor 走原生 resume，Web 走 visibilitychange。
    return onForeground(() => {
      void refreshInfo()
    })
  }, [refreshInfo])

  useEffect(() => {
    let delay: number | null = null
    if (daemon.state === 'starting') delay = 1_000
    else if (daemon.state === 'running') {
      delay = daemon.link === 'connecting' ? 2_000 : 30_000
    }
    if (delay === null) return
    const timer = setInterval(() => {
      if (!document.hidden) void refreshInfo()
    }, delay)
    return () => clearInterval(timer)
  }, [daemon.state, daemon.link, refreshInfo])

  // 设备控制卡只读本地状态（不查服务器）：停止态 2s 等原生拉起，运行中未连接 2s、已连接 30s。
  useEffect(() => {
    if (daemon.state !== 'running' && daemon.state !== 'stopped') return
    const delay = daemon.state === 'stopped' || adb.state !== 'connected' ? 2_000 : 30_000
    const timer = setInterval(() => {
      if (!document.hidden) void refresh()
    }, delay)
    return () => clearInterval(timer)
  }, [daemon.state, adb.state, refresh])

  const header = (
    <PageHeader
      title="本机"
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

  const adbState = adb.state
  const adbText = adbInfo(adbState)
  const adbLabel = adbAction(adbState)
  const screenText = screenInfo(viewer.status?.screenState ?? 'off', adbState, 'daemon')
  const browserText = browserInfo(viewer.status?.browserState ?? 'idle')

  return (
    <PageLayout className="bg-muted">
      {header}
      <main
        className="flex-1 space-y-6 overflow-auto p-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        {actionError ? (
          <p className="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
            {actionError}
          </p>
        ) : null}

        <Card>
          <div className="px-4 py-4">
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1.5">
                <Dot tone={view.tone} />
                <span className="text-[14px] leading-5 text-muted-foreground">{view.label}</span>
              </span>
              <div className="ml-auto shrink-0">
                {view.stopped ? (
                  <Button variant="primary" disabled={busy !== null} onClick={start}>
                    {busy === 'start' ? <Loader2 className="size-4 animate-spin" /> : '启动'}
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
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
                )}
              </div>
            </div>
            <h2 className="mt-4 text-[22px] leading-7 font-bold text-foreground">{view.title}</h2>
            <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{view.description}</p>
          </div>
        </Card>

        <Section title="接入信息">
          <Card>
            <div className="flex items-start gap-3 px-4 py-3.5">
              <div className="min-w-0 flex-1">
                <p className="text-[17px] leading-6 text-foreground">服务器</p>
                <p className="text-scroll mt-0.5 font-mono text-[15px] leading-6 text-muted-foreground">
                  {daemon.serverUrl ?? '—'}
                </p>
              </div>
              {daemon.serverUrl ? (
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="复制服务器地址"
                  className="shrink-0 text-primary"
                  onClick={() => {
                    void copy(daemon.serverUrl ?? '')
                    toast.success('已复制')
                  }}
                >
                  <Copy size={18} />
                </Button>
              ) : null}
            </div>
            <InfoRow label="电脑">
              <span className="truncate text-[17px] leading-6 text-foreground">
                {daemon.computerName ?? '—'}
              </span>
              <span className="shrink-0 text-[14px] leading-5 text-muted-foreground">
                编号 {daemon.computerId ?? '—'}
              </span>
            </InfoRow>
            <InfoRow label="接入器版本">
              <span className="text-scroll font-mono text-xs text-foreground">
                {status.version}
              </span>
            </InfoRow>
          </Card>
        </Section>

        <KeepAliveCard
          mode="daemon"
          batteryIgnoring={status.battery.ignoring}
          autoStart={status.autoStart}
          busy={busy !== null}
          phantomGuard={status.phantomGuard ?? { enabled: false, writable: false }}
          phantomGuardBusy={busy === 'phantomGuard'}
          adbState={adb.state}
          paired={adb.paired}
          serviceRunning={status.server.state === 'running' || status.daemon.state === 'running'}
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
                  <Dot tone={adbText.tone} />
                  <span className="text-[14px] leading-5 text-muted-foreground">
                    {adbText.label}
                  </span>
                </span>
                <div className="ml-auto shrink-0">
                  {adbLabel ? (
                    <Button variant="secondary" disabled={busy !== null} onClick={deviceControl}>
                      {busy === 'adb' ? <Loader2 className="size-4 animate-spin" /> : adbLabel}
                    </Button>
                  ) : null}
                </div>
              </div>
              <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                {adbDescription(adbState, 'daemon', adb.paired, daemon.state === 'starting')}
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

        <Section title="帮助与支持">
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
            <button
              type="button"
              className="flex w-full items-center justify-between gap-4 px-4 py-4 text-left hover:bg-muted/50"
              onClick={() => navigate('/help')}
            >
              <span>
                <span className="block text-[17px] leading-6 text-foreground">帮助中心</span>
                <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
                  安装、使用与常见问题
                </span>
              </span>
              <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
            </button>
          </Card>
        </Section>

        <div className="overflow-hidden rounded-2xl border border-destructive/40 bg-background">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-4 px-4 py-4 text-left"
            disabled={busy !== null}
            onClick={() => setExitOpen(true)}
          >
            <span>
              <span className="block text-[17px] leading-6 text-destructive">退出当前服务器</span>
              <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
                退出后可重新接入，数据不会删除
              </span>
            </span>
            <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
          </button>
        </div>
      </main>

      <Modal
        open={exitOpen}
        onOpenChange={setExitOpen}
        variant="confirm"
        busy={busy !== null}
        title="退出当前服务器？"
        description="退出后可重新接入，数据不会删除。"
        footer={
          <>
            <Button variant="destructive" size="lg" disabled={busy !== null} onClick={exitServer}>
              {busy === 'exit' ? <Loader2 className="size-4 animate-spin" /> : '退出当前服务器'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={busy !== null}
              onClick={() => setExitOpen(false)}
            >
              取消
            </Button>
          </>
        }
      />

      <KeepAliveGuide
        open={keepAliveOpen}
        onOpenChange={setKeepAliveOpen}
        onOpenSettings={openBatterySettings}
        description="锁屏时，任务不停、服务器照常派任务。"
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
        mode={adbSheetMode(adb.state)}
        adb={adb ? { state: adb.state, detail: adb.detail } : null}
        onClose={() => {
          setDeviceOpen(false)
          // 引导关掉时通道还没连上：这次切换作废，别等以后连上再替用户执行。
          if (adb.state !== 'connected') phantomGuard.cancel()
          void refresh()
        }}
      />
      {viewerSource ? (
        <ScreenViewer
          source={viewerSource}
          host="daemon"
          deviceControl={adb.state}
          onClose={() => setViewerSource(null)}
        />
      ) : null}
    </PageLayout>
  )
}
