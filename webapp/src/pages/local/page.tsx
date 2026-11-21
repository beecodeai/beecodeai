import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  Loader2,
  MessageCircle,
  Plug,
  RefreshCw,
  ShieldCheck,
  Square,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { BrandMark } from '@/components/brand-mark'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { APP_ENV, hostDisplayName } from '@/constants/env'
import { useClipboard } from '@/hooks/use-clipboard'
import { useLocalRuntimeStatus } from '@/hooks/use-local-runtime'
import { errorText } from '@/lib/sdk'
import { ensureLocalComputerAccess } from '@/services/local-computer'
import {
  hasLocalRuntime,
  LOCAL_SERVER_URL,
  type LocalAdbState,
  type LocalAddress,
  type LocalAddressType,
  type LocalDaemonState,
  type LocalServerState,
  localRuntime,
} from '@/services/local-runtime'
import { getServerUrl } from '@/services/server-url'
import { DeviceControlSheet } from './device-control-sheet'

type Tone = 'ok' | 'warn' | 'bad' | 'idle'

const ADDRESS_LABEL: Record<LocalAddressType, string> = {
  wifi: 'Wi-Fi',
  ethernet: '有线',
  usb: 'USB',
  hotspot: '热点',
  vpn: '私有网络',
  unknown: '其他网络',
}

function Dot({ tone }: { tone: Tone }) {
  const color =
    tone === 'ok'
      ? 'bg-success'
      : tone === 'warn'
        ? 'bg-amber-500'
        : tone === 'bad'
          ? 'bg-destructive'
          : 'bg-muted-foreground/40'
  return <span className={`size-1.5 shrink-0 rounded-full ${color}`} />
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
      {children}
    </div>
  )
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-3 text-xl font-semibold text-foreground">{title}</h2>
      {children}
    </section>
  )
}

function ServiceRow({
  label,
  children,
  action,
}: {
  label: string
  children?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="flex min-h-14 items-center gap-3 px-4 py-3.5">
      <p className="shrink-0 text-[17px] leading-6 text-foreground">{label}</p>
      <div className="flex min-w-0 items-center gap-1.5">{children}</div>
      {action ? <div className="ml-auto shrink-0">{action}</div> : null}
    </div>
  )
}

function KeepAliveStep({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode
  title: string
  description: string
}) {
  return (
    <div className="flex gap-3">
      <div className="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        <p className="text-[17px] leading-6 font-medium text-foreground">{title}</p>
        <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{description}</p>
      </div>
    </div>
  )
}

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
            <p className="text-scroll font-mono text-[16px] leading-6 text-foreground">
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

const DAEMON_LABEL: Record<LocalDaemonState, { label: string; tone: Tone }> = {
  running: { label: '已连接', tone: 'ok' },
  starting: { label: '连接中', tone: 'warn' },
  stopped: { label: '未连接', tone: 'warn' },
  unconfigured: { label: '未连接', tone: 'warn' },
}

export function adbInfo(state: LocalAdbState): { label: string; tone: Tone } {
  switch (state) {
    case 'connected':
      return { label: '已连接', tone: 'ok' }
    case 'waiting_pair':
      return { label: '等待配对', tone: 'warn' }
    case 'off':
      return { label: '未开启', tone: 'idle' }
    case 'disabled':
      return { label: '已关闭', tone: 'idle' }
    case 'not_ready':
      return { label: '不可用', tone: 'warn' }
    default:
      return { label: '未连接', tone: 'warn' }
  }
}

/** 设备控制状态对应的说明；状态多，不用嵌套三元。 */
export function adbDescription(state: LocalAdbState): string {
  switch (state) {
    case 'not_ready':
      return '先启动本机服务，运行环境就绪后才能用设备控制。'
    case 'off':
      return '开启后，智能体可以操作这台手机：截图、点按、安装应用。'
    case 'connected':
      return '智能体可以操作这台手机：截图、点按、安装应用。'
    case 'disabled':
      return '智能体不能操作这台手机。'
    case 'waiting_pair':
      return '无线调试的配对弹窗已经打开，接着填 6 位配对码。'
    default:
      return '无线调试已开启，但还没连上；关闭再重新开启无线调试后点检测。'
  }
}

/** 地址类型的补充说明；只有需要对方网络条件一致的类型才有。 */
export function addressHint(type: LocalAddressType): string {
  if (type === 'vpn') return ' · 需要对方也在同一私有网络'
  if (type === 'wifi') return ' · 需要对方也在同一个 Wi-Fi'
  return ''
}

/**
 * 首屏/启动中的同一个起点：按设计稿的绝对坐标对齐（852 帧：logo 视觉顶 273、标题顶 347、
 * 按钮底 532）。两个状态共用，切换时 logo 和标题不跳。270 是从 WebView 顶算的绝对位置，
 * 减去状态栏高度是因为 HeroShell 本身已经落在安全区里面。
 */
const HERO_TOP = 'calc(270px - var(--safe-area-top))'

function HeroShell({ children }: { children: React.ReactNode }) {
  return (
    <div
      className="flex h-full flex-col items-center overflow-auto px-6 text-center"
      style={{
        paddingTop: HERO_TOP,
        paddingBottom: 'calc(1rem + var(--safe-area-bottom))',
      }}
    >
      {children}
    </div>
  )
}

function Brand() {
  return <BrandMark className="h-auto w-[76px] text-brand" />
}

export function LocalPage({ standalone = false }: { standalone?: boolean }) {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const local = hasLocalRuntime()
  const { status, error, refresh } = useLocalRuntimeStatus(local)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [deviceOpen, setDeviceOpen] = useState(false)
  const [keepAliveOpen, setKeepAliveOpen] = useState(false)
  const retryAfterRestartRef = useRef(false)
  const autoEnterRef = useRef(false)
  const [refreshing, setRefreshing] = useState(false)

  const server = status?.server
  const daemon = status?.daemon
  const adb = status?.adb
  const state = server?.state ?? 'idle'
  const detail = server?.detail ?? ''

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

  const runAction = useCallback(
    async (name: string, action: () => Promise<void>) => {
      if (busy) return
      setBusy(name)
      setActionError(null)
      try {
        await action()
        refresh()
      } catch (cause) {
        setActionError(errorText(cause))
      } finally {
        setBusy(null)
      }
    },
    [busy, refresh],
  )

  const start = useCallback(() => {
    void runAction('start', async () => {
      const before = (await localRuntime.status().catch(() => null))?.server.state ?? 'idle'
      await localRuntime.startServer()
      await waitForStateChange(before)
    })
  }, [runAction, waitForStateChange])

  const stop = useCallback(() => {
    void runAction('stop', () => localRuntime.stopServer())
  }, [runAction])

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

  const checkDeviceControl = useCallback(() => {
    void runAction('adb', async () => {
      await localRuntime.refreshAdb()
      await waitForAdbConnected()
    })
  }, [runAction, waitForAdbConnected])

  const openBatterySettings = useCallback(() => {
    // 先收起引导层，返回 App 时直接看到卡片状态刷新。
    setKeepAliveOpen(false)
    void localRuntime.openBatterySettings().catch((cause) => {
      setActionError(errorText(cause))
    })
  }, [])

  // 刷新要有反馈：按钮转圈，成功/失败都给提示。
  const refreshWithFeedback = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      if (await refresh()) toast.success('已刷新')
      else toast.error('刷新失败，请重试')
    } finally {
      setRefreshing(false)
    }
  }, [refresh, refreshing])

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
    if (!standalone || autoEnterRef.current) return
    if (runtime.status !== 'setup' && runtime.status !== 'error') return
    autoEnterRef.current = true
    runtime.handleSetupComplete(LOCAL_SERVER_URL, server?.bootstrapCode ?? undefined)
  }, [standalone, state, runtime, server?.bootstrapCode])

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

  if (state === 'failed' || (state === 'running' && runtime.status === 'error')) {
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
    const adbState = adb?.state ?? 'not_ready'
    const info = adbInfo(adbState)
    const adbBusy = busy === 'adb'
    const canPair = adbState === 'off' || adbState === 'waiting_pair'
    return (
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
              <ServiceRow label="数据库">
                <Dot tone="ok" />
                <span className="text-[14px] leading-5 text-muted-foreground">正常</span>
              </ServiceRow>
              <ServiceRow label="搜索">
                <Dot tone={server?.search === 'ok' ? 'ok' : 'warn'} />
                <span className="text-[14px] leading-5 text-muted-foreground">
                  {server?.search === 'ok' ? '可用' : '不可用'}
                </span>
              </ServiceRow>
              <ServiceRow
                label="守护进程"
                action={
                  daemonInfo.label === '未连接' ? (
                    <Button variant="secondary" disabled={busy !== null} onClick={reconnectDaemon}>
                      {busy === 'daemon' ? <Loader2 className="size-4 animate-spin" /> : '重新连接'}
                    </Button>
                  ) : daemonInfo.label === '连接中' ? (
                    <Loader2 className="size-4 animate-spin text-muted-foreground" />
                  ) : null
                }
              >
                <Dot tone={daemonInfo.tone} />
                <span className="text-[14px] leading-5 text-muted-foreground">
                  {daemonInfo.label}
                </span>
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
            </Card>
          </Section>

          <Section title="后台运行">
            <Card>
              <div className="px-4 py-4">
                <div className="flex items-center gap-3">
                  <span className="flex items-center gap-1.5">
                    <Dot tone={status.battery.ignoring ? 'ok' : 'warn'} />
                    <span className="text-[14px] leading-5 text-muted-foreground">
                      {status.battery.ignoring ? '已设置' : '未设置'}
                    </span>
                  </span>
                  <div className="ml-auto shrink-0">
                    <Button variant="secondary" onClick={() => setKeepAliveOpen(true)}>
                      {status.battery.ignoring ? '查看设置' : '去设置'}
                    </Button>
                  </div>
                </div>
                <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                  {status.battery.ignoring
                    ? '锁屏后，任务不停，其他设备照常连'
                    : '锁屏后，任务可能停，其他设备也可能连不上'}
                </p>
              </div>
            </Card>
          </Section>

          <Section title="设备控制">
            <Card>
              <div className="px-4 py-4">
                <div className="flex items-center gap-3">
                  <span className="flex items-center gap-1.5">
                    <Dot tone={info.tone} />
                    <span className="text-[14px] leading-5 text-muted-foreground">
                      {info.label}
                    </span>
                  </span>
                  <div className="ml-auto shrink-0">
                    {adbState === 'connected' ? (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => setDeviceControl(false)}
                      >
                        关闭
                      </Button>
                    ) : adbState === 'disabled' ? (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => setDeviceControl(true)}
                      >
                        {adbBusy ? <Loader2 className="size-4 animate-spin" /> : '开启'}
                      </Button>
                    ) : canPair ? (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => setDeviceOpen(true)}
                      >
                        {adbState === 'off' ? '开启无线调试' : '继续配对'}
                      </Button>
                    ) : adbState === 'disconnected' ? (
                      <Button
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => checkDeviceControl()}
                      >
                        {adbBusy ? <Loader2 className="size-4 animate-spin" /> : '检测'}
                      </Button>
                    ) : adbState === 'not_ready' ? null : (
                      <Loader2 className="size-4 animate-spin text-muted-foreground" />
                    )}
                  </div>
                </div>
                <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                  {adbDescription(adbState)}
                </p>
                {adbState === 'disconnected' && adb?.detail ? (
                  <p className="mt-1 text-[14px] leading-5 text-destructive">{adb.detail}</p>
                ) : null}
              </div>
            </Card>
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
        <Drawer open={keepAliveOpen} onOpenChange={setKeepAliveOpen}>
          <DrawerContent>
            <DrawerHeader>
              <DrawerTitle className="text-[18px] leading-7">保持后台运行</DrawerTitle>
              <DrawerDescription className="mt-1 text-[14px] leading-5">
                锁屏时，任务不停、其他设备照常连。
              </DrawerDescription>
            </DrawerHeader>
            <div className="space-y-8 px-4 pt-8">
              <KeepAliveStep
                icon={<Plug size={18} />}
                title="保持插电"
                description="长期运行请插电，避免手机进入休眠。"
              />
              <KeepAliveStep
                icon={<ShieldCheck size={18} />}
                title="关闭省电限制"
                description="在系统设置里允许本应用「无限制」运行。"
              />
            </div>
            <div className="px-4 pb-5 pt-9">
              <Button size="lg" className="w-full" onClick={openBatterySettings}>
                去设置
              </Button>
            </div>
          </DrawerContent>
        </Drawer>
        <DeviceControlSheet
          open={deviceOpen}
          adb={adb ? { state: adb.state, detail: adb.detail } : null}
          onClose={() => {
            setDeviceOpen(false)
            refresh()
          }}
        />
      </PageLayout>
    )
  }

  return (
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
      </HeroShell>
      {alert}
    </PageLayout>
  )
}
