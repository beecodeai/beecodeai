import { AlertTriangle, Check, ChevronRight, Copy, Loader2, RefreshCw, Square } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Switch,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import {
  type ControlPlaneStatus,
  controlPlane,
  type DesktopSettings,
  type LocalServerStatus,
  type SharingStatus,
} from '@/services/control-plane'
import { ensureLocalComputerAccess, isLocalBusinessUrl } from '@/services/local-computer'
import { getServerUrl } from '@/services/server-url'

type Tone = 'ok' | 'warn' | 'bad' | 'idle'
type Mode = 'local' | 'remote'
type LocalState = 'running' | 'stopped' | 'not-installed' | 'installing' | 'starting' | 'failed'

interface Failure {
  summary: string
  detail: string
}
interface LocalFailure {
  kind: 'install' | 'start'
  detail: string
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

function Muted({ children }: { children: React.ReactNode }) {
  return <span className="text-[14px] leading-5 text-muted-foreground">{children}</span>
}

function Mono({ children }: { children: React.ReactNode }) {
  return (
    <span className="text-scroll max-w-[280px] font-mono text-xs leading-5 text-foreground">
      {children}
    </span>
  )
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

function Row({
  label,
  children,
  action,
}: {
  label: string
  children?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="grid min-h-14 grid-cols-[100px_1fr_auto] items-center gap-3 px-5 py-3.5">
      <p className="text-[17px] leading-6 text-foreground">{label}</p>
      <div className="flex min-w-0 items-center gap-1.5">{children}</div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

function CopyButton({ value }: { value: string }) {
  const { copy, copied } = useClipboard()
  return (
    <Button
      variant="ghost"
      size="icon"
      aria-label={`复制 ${value}`}
      className="size-9 shrink-0 text-primary"
      onClick={() => void copy(value)}
    >
      {copied ? <Check size={17} /> : <Copy size={17} />}
    </Button>
  )
}

function DetailBlock({ detail }: { detail: string }) {
  const { copy, copied } = useClipboard()
  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-3">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm text-destructive">详细信息</p>
        <Button variant="ghost" size="sm" onClick={() => void copy(detail)}>
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-destructive">
        {detail}
      </pre>
    </div>
  )
}

function FailureBanner({ failure }: { failure: Failure }) {
  return (
    <div className="rounded-xl border border-destructive/40 bg-destructive/5 p-4">
      <p className="text-[15px] leading-6 text-destructive">{failure.summary}</p>
      <div className="mt-3">
        <DetailBlock detail={failure.detail} />
      </div>
    </div>
  )
}

function ProgressBar() {
  return (
    <div className="relative mt-4 h-1 w-full overflow-hidden rounded-full bg-muted">
      <div className="absolute inset-y-0 animate-indeterminate-bar rounded-full bg-primary/60" />
    </div>
  )
}

function SwitchRow({
  label,
  description,
  checked,
  disabled,
  hint,
  onCheckedChange,
}: {
  label: string
  description: string
  checked: boolean
  disabled?: boolean
  hint?: string
  onCheckedChange: (checked: boolean) => void
}) {
  return (
    <div className="flex items-start justify-between gap-4 px-5 py-3.5">
      <div className="min-w-0">
        <p className="text-[17px] leading-6 text-foreground">{label}</p>
        <p className="mt-0.5 text-[15px] leading-6 text-muted-foreground">{description}</p>
        {hint ? <p className="mt-1 text-[13px] leading-5 text-muted-foreground">{hint}</p> : null}
      </div>
      <Switch checked={checked} disabled={disabled} onCheckedChange={onCheckedChange} />
    </div>
  )
}

function LinkRow({
  label,
  description,
  onClick,
}: {
  label: string
  description: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left hover:bg-muted/50"
      onClick={onClick}
    >
      <span>
        <span className="block text-[17px] leading-6 text-foreground">{label}</span>
        <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
          {description}
        </span>
      </span>
      <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
    </button>
  )
}

function AddressRow({ url, label }: { url: string; label: string }) {
  return (
    <div className="flex items-start gap-3 px-5 py-3.5">
      <div className="min-w-0 flex-1">
        <p className="text-scroll font-mono text-[15px] leading-6 text-foreground">{url}</p>
        <p className="mt-0.5 text-[14px] leading-5 text-muted-foreground">{label}</p>
      </div>
      <CopyButton value={url} />
    </div>
  )
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

function urlIsLoopback(url: string): boolean {
  try {
    return isLoopback(new URL(url).hostname)
  } catch {
    return false
  }
}

function parseOutput(output: string): { health?: boolean; taskState?: string } {
  if (!output) return {}
  try {
    return JSON.parse(output) as { health?: boolean; taskState?: string }
  } catch {
    return {}
  }
}

function sharingHint(sharing: SharingStatus): string | null {
  if (!sharing.enabled) return null
  switch (sharing.state) {
    case 'ready':
      return null
    case 'rules-missing':
      return '共享规则缺失，关闭后再开启一次。'
    case 'port-taken':
      return '监听端口被占用，其他设备暂时连不上。'
    case 'firewall-missing':
      return '防火墙没有放行，其他设备暂时连不上。'
    default:
      return '共享状态未知，其他设备可能连不上。'
  }
}

function searchText(state: LocalServerStatus['searchState']): { label: string; tone: Tone } | null {
  switch (state) {
    case 'normal':
      return { label: '正常', tone: 'ok' }
    case 'rebuilding':
      return { label: '正在重建', tone: 'warn' }
    case 'degraded':
      return { label: '部分可用', tone: 'warn' }
    case 'unavailable':
      return { label: '不可用', tone: 'bad' }
    default:
      return null
  }
}

function readMode(
  explicit: string | null,
  status: ControlPlaneStatus,
  localServer: LocalServerStatus,
): Mode {
  const businessUrl = getServerUrl()
  const localUrl = localServer.publicUrl
  if (businessUrl) return localUrl && isLocalBusinessUrl(businessUrl, localUrl) ? 'local' : 'remote'
  const daemonUrl = status.configured ? status.server_url : null
  if (daemonUrl) return localUrl && isLocalBusinessUrl(daemonUrl, localUrl) ? 'local' : 'remote'
  return explicit === 'remote' ? 'remote' : 'local'
}

/** 接入器已接入服务器：以隧道状态为准；health 只表示进程健康，服务器断开时仍是 true。 */
function daemonConnected(status: ControlPlaneStatus): boolean {
  return status.register_state === 'registered' && parseOutput(status.output).health === true
}

interface RemoteView {
  tone: Tone
  label: string
  title: string
  description: string
  action: 'stop' | 'start' | null
  linkState: 'online' | 'connecting' | 'starting' | 'offline'
  spinner?: boolean
}

function remoteView(status: ControlPlaneStatus, starting: boolean): RemoteView {
  if (starting) {
    return {
      tone: 'warn',
      label: '正在启动',
      title: '接入器正在启动',
      description: '正在准备运行环境…',
      action: null,
      linkState: 'starting',
      spinner: true,
    }
  }
  const register = status.register_state
  if (register === 'deleted' || register === 'deleting') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '这台电脑已被移除',
      description: '在服务器的「我的 → 电脑」里重新添加，拿到新配置码后，离开这里重新接入。',
      action: null,
      linkState: 'offline',
    }
  }
  if (register === 'blocked') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '配置码已失效',
      description: '在服务器的「我的 → 电脑」里重新获取配置码，离开这里重新接入。',
      action: null,
      linkState: 'offline',
    }
  }
  if (register === 'superseded') {
    return {
      tone: 'warn',
      label: '运行中 · 未接入',
      title: '接入器需要重启',
      description: '停止后再启动，就能恢复。',
      action: 'stop',
      linkState: 'offline',
    }
  }
  const output = parseOutput(status.output)
  // 先看隧道状态：health 只表示接入器进程健康，服务器断开时仍是 true。
  // 先判 health 会把「正在接入服务器」显示成「已接入服务器」。
  if (register === 'registered') {
    return daemonConnected(status)
      ? {
          tone: 'ok',
          label: '运行中 · 已接入',
          title: '已接入服务器',
          description: '服务器可以给这台电脑派任务。',
          action: 'stop',
          linkState: 'online',
        }
      : {
          tone: 'idle',
          label: '已停止',
          title: '接入器已停止',
          description: '启动后，服务器可以继续给这台电脑派任务。',
          action: 'start',
          linkState: 'offline',
        }
  }
  if (register === 'registering' || register === 'retrying') {
    return {
      tone: 'warn',
      label: '运行中 · 接入中',
      title: '正在接入服务器',
      description: '网络恢复后会自动重连。',
      action: 'stop',
      linkState: 'connecting',
    }
  }
  if (output.taskState === 'Running') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '连不上服务器',
      description: '网络恢复后会自动重试。',
      action: null,
      linkState: 'offline',
    }
  }
  return {
    tone: 'idle',
    label: '已停止',
    title: '接入器已停止',
    description: '启动后，服务器可以继续给这台电脑派任务。',
    action: 'start',
    linkState: 'offline',
  }
}

function ReadError({
  summary,
  detail,
  onRetry,
}: {
  summary: string
  detail: string
  onRetry: () => void
}) {
  return (
    <div className="flex flex-col items-center px-6 py-16 text-center">
      <div className="flex size-[76px] items-center justify-center rounded-[20px] bg-destructive/10">
        <AlertTriangle size={34} className="text-destructive" />
      </div>
      <h1 className="mt-4 text-[22px] font-bold leading-[31px] text-foreground">{summary}</h1>
      <div className="mt-4 w-full max-w-[460px] text-left">
        <DetailBlock detail={detail} />
      </div>
      <Button variant="primary" size="lg" className="mt-6 w-full max-w-[300px]" onClick={onRetry}>
        重试
      </Button>
    </div>
  )
}

export function ControlPanel() {
  const appRuntime = useOptionalAppRuntime()
  const navigate = useNavigate()
  const location = useLocation()
  const [status, setStatus] = useState<ControlPlaneStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [localServer, setLocalServer] = useState<LocalServerStatus | null>(null)
  const [localError, setLocalError] = useState<string | null>(null)
  const [desktopSettings, setDesktopSettings] = useState<DesktopSettings | null>(null)
  const [sharing, setSharing] = useState<SharingStatus | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [failure, setFailure] = useState<Failure | null>(null)
  const [localFailure, setLocalFailure] = useState<LocalFailure | null>(null)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const busyRef = useRef<string | null>(null)
  busyRef.current = busy

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await controlPlane.status())
      setStatusError(null)
      return true
    } catch (cause) {
      setStatusError(errorText(cause))
      return false
    }
  }, [])

  const refreshLocalServer = useCallback(async () => {
    try {
      setLocalServer(await controlPlane.localServerStatus())
      setLocalError(null)
      return true
    } catch (cause) {
      setLocalError(errorText(cause))
      return false
    }
  }, [])

  const refreshSettings = useCallback(async () => {
    try {
      setDesktopSettings(await controlPlane.desktopSettings())
    } catch {
      setDesktopSettings(null)
    }
  }, [])

  const refreshSharing = useCallback(async () => {
    try {
      setSharing(await controlPlane.sharingStatus())
    } catch {
      setSharing(null)
    }
  }, [])

  useEffect(() => {
    void refreshStatus()
    void refreshLocalServer()
    void refreshSettings()
    void refreshSharing()
  }, [refreshStatus, refreshLocalServer, refreshSettings, refreshSharing])

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || busyRef.current) return
      void refreshStatus()
    }, 4000)
    return () => window.clearInterval(timer)
  }, [refreshStatus])

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.hidden || busyRef.current) return
      void refreshLocalServer()
    }, 15000)
    return () => window.clearInterval(timer)
  }, [refreshLocalServer])

  useEffect(() => {
    if (localServer?.running) setLocalFailure(null)
  }, [localServer?.running])

  const enterBusiness = useCallback(
    (next: LocalServerStatus) => {
      if (!next.publicUrl || getServerUrl()) return
      appRuntime?.handleSetupComplete(next.publicUrl, next.bootstrapCode ?? undefined)
      navigate('/')
    },
    [appRuntime, navigate],
  )

  const installLocal = useCallback(async () => {
    if (busyRef.current) return
    setBusy('install')
    setLocalFailure(null)
    setFailure(null)
    try {
      const next = await controlPlane.localServerInstall()
      setLocalServer(next)
      const url = getServerUrl()
      if (url) await ensureLocalComputerAccess(url).catch(() => undefined)
      else enterBusiness(next)
    } catch (cause) {
      setLocalFailure({ kind: 'install', detail: errorText(cause) })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [enterBusiness, refreshStatus])

  const startLocal = useCallback(async () => {
    if (busyRef.current) return
    setBusy('start')
    setLocalFailure(null)
    setFailure(null)
    try {
      const next = await controlPlane.localServerStart()
      setLocalServer(next)
      const url = getServerUrl()
      if (url) await ensureLocalComputerAccess(url).catch(() => undefined)
      else enterBusiness(next)
    } catch (cause) {
      setLocalFailure({ kind: 'start', detail: errorText(cause) })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [enterBusiness, refreshStatus])

  const stopLocal = useCallback(async () => {
    if (busyRef.current || !status) return
    setBusy('stop')
    setFailure(null)
    try {
      if (status.configured) await controlPlane.stopDaemon()
      setLocalServer(await controlPlane.localServerStop())
    } catch (cause) {
      setFailure({ summary: '停止失败。', detail: errorText(cause) })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus, status])

  const reconnectDaemon = useCallback(async () => {
    if (busyRef.current) return
    setBusy('reconnect')
    setFailure(null)
    try {
      const url = getServerUrl()
      if (url) await ensureLocalComputerAccess(url)
      else await controlPlane.restartDaemon()
    } catch (cause) {
      setFailure({ summary: '重新接入失败。', detail: errorText(cause) })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus])

  const startDaemon = useCallback(async () => {
    if (busyRef.current) return
    setBusy('daemon-start')
    setFailure(null)
    try {
      await controlPlane.startDaemon()
    } catch (cause) {
      setFailure({ summary: '启动接入器失败。', detail: errorText(cause) })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus])

  const stopDaemon = useCallback(async () => {
    if (busyRef.current) return
    setBusy('daemon-stop')
    setFailure(null)
    try {
      await controlPlane.stopDaemon()
    } catch (cause) {
      setFailure({ summary: '停止接入器失败。', detail: errorText(cause) })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus])

  const toggleSharing = useCallback(
    async (next: boolean) => {
      if (busyRef.current) return
      setBusy('sharing')
      setFailure(null)
      try {
        setSharing(next ? await controlPlane.enableSharing() : await controlPlane.disableSharing())
      } catch (cause) {
        setFailure({ summary: '共享设置失败。', detail: errorText(cause) })
        await refreshSharing()
      } finally {
        setBusy(null)
      }
    },
    [refreshSharing],
  )

  const toggleKeepAwake = useCallback(
    async (enabled: boolean) => {
      if (busyRef.current) return
      setBusy('settings')
      setFailure(null)
      try {
        await controlPlane.setKeepAwake(enabled)
        await refreshSettings()
      } catch (cause) {
        setFailure({ summary: '保存设置失败。', detail: errorText(cause) })
        await refreshSettings()
      } finally {
        setBusy(null)
      }
    },
    [refreshSettings],
  )

  const toggleRunAsAdmin = useCallback(
    async (enabled: boolean) => {
      if (busyRef.current) return
      setBusy('settings')
      setFailure(null)
      try {
        await controlPlane.setRunAsAdmin(enabled)
        await refreshSettings()
        await refreshStatus()
      } catch (cause) {
        setFailure({ summary: '保存设置失败。', detail: errorText(cause) })
        await refreshSettings()
      } finally {
        setBusy(null)
      }
    },
    [refreshSettings, refreshStatus],
  )

  const manualRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      const [okStatus, okLocal] = await Promise.all([refreshStatus(), refreshLocalServer()])
      void refreshSettings()
      void refreshSharing()
      if (okStatus && okLocal) toast.success('已刷新')
      else toast.error('刷新失败，请重试。')
    } finally {
      setRefreshing(false)
    }
  }, [refreshLocalServer, refreshSharing, refreshSettings, refreshStatus, refreshing])

  const leave = useCallback(async () => {
    if (busyRef.current) return
    setLeaveOpen(false)
    setBusy('leave')
    setFailure(null)
    try {
      await appRuntime?.leaveServer()
      navigate('/')
    } catch (cause) {
      setFailure({ summary: '离开失败。', detail: errorText(cause) })
    } finally {
      setBusy(null)
    }
  }, [appRuntime, navigate])

  const header = (
    <PageHeader
      title="本机"
      className="[&_h1]:text-[24px]"
      rightAction={
        <Button
          variant="ghost"
          size="icon"
          aria-label="刷新"
          disabled={busy !== null || refreshing}
          onClick={() => void manualRefresh()}
        >
          {refreshing ? <Loader2 className="size-[18px] animate-spin" /> : <RefreshCw size={18} />}
        </Button>
      }
    />
  )

  if (!status || !localServer) {
    const summary = statusError ? '读取本机状态失败' : localError ? '读取本机服务状态失败' : null
    const detail = statusError ?? localError
    return (
      <div className="flex h-full flex-col bg-muted">
        {header}
        {summary && detail ? (
          <ReadError
            summary={summary}
            detail={detail}
            onRetry={() => {
              void refreshStatus()
              void refreshLocalServer()
            }}
          />
        ) : (
          <div className="flex flex-1 items-center justify-center">
            <Loader2 className="size-5 animate-spin text-muted-foreground" />
          </div>
        )}
      </div>
    )
  }

  const mode = readMode(new URLSearchParams(location.search).get('mode'), status, localServer)
  const running = localServer.running
  const daemonOnline = daemonConnected(status)
  const localState: LocalState = localFailure
    ? 'failed'
    : busy === 'install'
      ? 'installing'
      : busy === 'start'
        ? 'starting'
        : !localServer.installed
          ? 'not-installed'
          : running
            ? 'running'
            : 'stopped'
  const localStatusText =
    localState === 'running'
      ? '运行中'
      : localState === 'installing'
        ? '正在安装…'
        : localState === 'starting'
          ? '正在启动…'
          : localState === 'failed'
            ? localFailure?.kind === 'install'
              ? '安装失败'
              : '启动失败'
            : localState === 'not-installed'
              ? '未安装'
              : '已停止'
  const localTone: Tone =
    localState === 'running'
      ? 'ok'
      : localState === 'installing' || localState === 'starting'
        ? 'warn'
        : localState === 'failed'
          ? 'bad'
          : 'idle'
  const search = searchText(localServer.searchState)
  const publicLabel = localServer.publicUrl
    ? urlIsLoopback(localServer.publicUrl) || localServer.localOnly
      ? '本机'
      : '局域网'
    : null
  const leaveDescription =
    mode === 'local'
      ? '会停止本机服务并退出登录。这台电脑上的数据不会删除。'
      : '会断开这台电脑与服务器的接入并退出登录。服务器上的数据不会删除。'
  const remote = mode === 'remote' ? remoteView(status, busy === 'daemon-start') : null

  return (
    <div className="flex h-full flex-col bg-muted">
      {header}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl space-y-8 px-5 py-6">
          {failure ? <FailureBanner failure={failure} /> : null}

          {mode === 'local' ? (
            <>
              <Section title="本机服务">
                <Card>
                  <Row
                    label="运行状态"
                    action={
                      localState === 'running' ? (
                        <Button
                          variant="primary"
                          size="sm"
                          className="gap-1.5"
                          disabled={busy !== null}
                          onClick={() => void stopLocal()}
                        >
                          {busy === 'stop' ? (
                            <Loader2 className="size-4 animate-spin" />
                          ) : (
                            <>
                              <Square size={11} fill="currentColor" />
                              停止服务
                            </>
                          )}
                        </Button>
                      ) : localState === 'stopped' ? (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => void startLocal()}
                        >
                          启动服务
                        </Button>
                      ) : localState === 'not-installed' ? (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() => void installLocal()}
                        >
                          安装并启动
                        </Button>
                      ) : localState === 'failed' ? (
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={busy !== null}
                          onClick={() =>
                            void (localFailure?.kind === 'install' ? installLocal() : startLocal())
                          }
                        >
                          重试
                        </Button>
                      ) : (
                        <Loader2 className="size-4 animate-spin text-muted-foreground" />
                      )
                    }
                  >
                    <Dot tone={localTone} />
                    <Muted>{localStatusText}</Muted>
                  </Row>

                  {localState === 'running' ? (
                    <>
                      <Row label="数据库">
                        <Dot tone="ok" />
                        <Muted>正常</Muted>
                      </Row>
                      {search ? (
                        <Row label="搜索">
                          <Dot tone={search.tone} />
                          <Muted>{search.label}</Muted>
                        </Row>
                      ) : null}
                      <Row
                        label="接入状态"
                        action={
                          daemonOnline ? null : (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={busy !== null}
                              onClick={() => void reconnectDaemon()}
                            >
                              {busy === 'reconnect' ? (
                                <Loader2 className="size-4 animate-spin" />
                              ) : (
                                '重新接入'
                              )}
                            </Button>
                          )
                        }
                      >
                        <Dot tone={daemonOnline ? 'ok' : 'warn'} />
                        <Muted>{daemonOnline ? '已接入' : '未接入'}</Muted>
                      </Row>
                      <Row label="版本">
                        <Mono>{localServer.serverBuildId ?? '—'}</Mono>
                      </Row>
                    </>
                  ) : (
                    <div className="px-5 py-4">
                      <p className="text-[15px] leading-6 text-muted-foreground">
                        {localState === 'not-installed'
                          ? '服务装在这台电脑上，任务和数据也保存在这里。'
                          : localState === 'stopped'
                            ? '启动后，就能在这台电脑上使用艺爪编程，其他设备也能连。'
                            : localState === 'installing'
                              ? '正在准备运行环境…'
                              : localState === 'starting'
                                ? '正在启动服务…'
                                : localState === 'failed'
                                  ? localFailure?.kind === 'install'
                                    ? '本机服务没有安装完成。'
                                    : '本机服务没有启动。'
                                  : ''}
                      </p>
                      {localState === 'installing' || localState === 'starting' ? (
                        <>
                          <ProgressBar />
                          <p className="mt-4 text-[14px] leading-5 text-muted-foreground">
                            {localState === 'installing'
                              ? '首次安装需要几分钟，请保持窗口打开。'
                              : '首次启动会久一点。'}
                          </p>
                        </>
                      ) : null}
                      {localState === 'failed' && localFailure ? (
                        <div className="mt-4">
                          <DetailBlock detail={localFailure.detail} />
                        </div>
                      ) : null}
                    </div>
                  )}
                </Card>
              </Section>

              {localState === 'running' ? (
                <>
                  <Section title="访问地址">
                    <Card>
                      {sharing?.visible ? (
                        <SwitchRow
                          label="允许其他设备访问"
                          description="开启后，同一网络的其他设备可以打开这个服务。"
                          checked={sharing.enabled}
                          disabled={busy !== null}
                          onCheckedChange={(next) => void toggleSharing(next)}
                        />
                      ) : null}
                      {sharing?.visible && busy === 'sharing' ? (
                        <p className="px-5 pb-3 text-[14px] leading-5 text-muted-foreground">
                          正在配置共享…
                        </p>
                      ) : null}
                      {sharing && busy !== 'sharing' && sharingHint(sharing) ? (
                        <p className="px-5 pb-3 text-[13px] leading-5 text-amber-700">
                          {sharingHint(sharing)}
                        </p>
                      ) : null}
                      {localServer.publicUrl ? (
                        <AddressRow url={localServer.publicUrl} label={publicLabel ?? ''} />
                      ) : null}
                      {sharing?.enabled &&
                      sharing.state === 'ready' &&
                      sharing.lanUrl &&
                      sharing.lanUrl !== localServer.publicUrl ? (
                        <AddressRow url={sharing.lanUrl} label="局域网" />
                      ) : null}
                      {!localServer.publicUrl && !sharing?.lanUrl ? (
                        <div className="px-5 py-4">
                          <p className="text-[17px] leading-6 text-foreground">仅本机可用</p>
                          <p className="mt-0.5 text-[14px] leading-5 text-muted-foreground">
                            接入局域网或私有网络后，其他设备才能连接。
                          </p>
                        </div>
                      ) : null}
                    </Card>
                  </Section>

                  {desktopSettings?.supported ? (
                    <Section title="后台运行">
                      <Card>
                        <SwitchRow
                          label="保持系统唤醒"
                          description="开启后，电脑不会自动睡眠；关闭后，电脑睡眠时任务可能中断。"
                          checked={desktopSettings.keepAwake}
                          disabled={busy !== null}
                          onCheckedChange={(checked) => void toggleKeepAwake(checked)}
                        />
                        <SwitchRow
                          label="以管理员权限运行"
                          description="开启后，Windows 会请求授权，并重启接入器。"
                          checked={desktopSettings.runAsAdmin}
                          disabled={busy !== null || !desktopSettings.canRunAsAdmin}
                          hint={
                            desktopSettings.canRunAsAdmin ? undefined : '需要管理员账号才能开启。'
                          }
                          onCheckedChange={(checked) => void toggleRunAsAdmin(checked)}
                        />
                      </Card>
                    </Section>
                  ) : null}
                </>
              ) : null}
            </>
          ) : status.configured ? (
            <>
              {remote ? (
                <Card>
                  <div className="px-5 py-4">
                    <div className="flex items-center gap-3">
                      <span className="flex items-center gap-1.5">
                        <Dot tone={remote.tone} />
                        <span className="text-[14px] leading-5 text-muted-foreground">
                          {remote.label}
                        </span>
                      </span>
                      <div className="ml-auto shrink-0">
                        {remote.spinner ? (
                          <Loader2 className="size-4 animate-spin text-muted-foreground" />
                        ) : remote.action ? (
                          <Button
                            variant={remote.action === 'stop' ? 'secondary' : 'primary'}
                            size="sm"
                            disabled={busy !== null}
                            onClick={() =>
                              void (remote.action === 'stop' ? stopDaemon() : startDaemon())
                            }
                          >
                            {busy === 'daemon-stop' || busy === 'daemon-start' ? (
                              <Loader2 className="size-4 animate-spin" />
                            ) : remote.action === 'stop' ? (
                              '停止'
                            ) : (
                              '启动'
                            )}
                          </Button>
                        ) : null}
                      </div>
                    </div>
                    <h2 className="mt-4 text-[22px] font-bold leading-7 text-foreground">
                      {remote.title}
                    </h2>
                    <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                      {remote.description}
                    </p>
                  </div>
                  <Row label="服务器">
                    <Mono>{status.server_url ?? '—'}</Mono>
                    {status.server_url ? <CopyButton value={status.server_url} /> : null}
                  </Row>
                  <Row label="版本">
                    <Mono>{status.daemon_build_id ?? '—'}</Mono>
                  </Row>
                </Card>
              ) : null}

              {remote &&
              (remote.linkState === 'online' || remote.linkState === 'connecting') &&
              desktopSettings?.supported ? (
                <Section title="后台运行">
                  <Card>
                    <SwitchRow
                      label="保持系统唤醒"
                      description="开启后，电脑不会自动睡眠；关闭后，电脑睡眠时任务可能中断。"
                      checked={desktopSettings.keepAwake}
                      disabled={busy !== null}
                      onCheckedChange={(checked) => void toggleKeepAwake(checked)}
                    />
                    <SwitchRow
                      label="以管理员权限运行"
                      description="开启后，Windows 会请求授权，并重启接入器。"
                      checked={desktopSettings.runAsAdmin}
                      disabled={busy !== null || !desktopSettings.canRunAsAdmin}
                      hint={desktopSettings.canRunAsAdmin ? undefined : '需要管理员账号才能开启。'}
                      onCheckedChange={(checked) => void toggleRunAsAdmin(checked)}
                    />
                  </Card>
                </Section>
              ) : null}
            </>
          ) : (
            <Card>
              <div className="px-5 py-8 text-center">
                <h2 className="text-[22px] font-bold leading-7 text-foreground">
                  还没有接入服务器
                </h2>
                <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                  接入服务器后，服务器才能给这台电脑派任务。
                </p>
                <Button
                  variant="primary"
                  className="mt-5"
                  onClick={() => navigate('/desktop/connect')}
                >
                  接入
                </Button>
              </div>
            </Card>
          )}

          <Section title="其他">
            <Card>
              <LinkRow
                label="运行日志"
                description={
                  mode === 'local'
                    ? '查看并导出服务器和接入器的运行记录。'
                    : '查看并导出接入器的运行记录。'
                }
                onClick={() => navigate('/diagnostics')}
              />
            </Card>
          </Section>

          {mode === 'local' ? (
            localServer.installed ? (
              <LeaveCard
                description="停止本机服务并退出登录；本机数据不会删除。"
                onClick={() => setLeaveOpen(true)}
              />
            ) : null
          ) : status.configured ? (
            <LeaveCard
              description="断开这台电脑与服务器的接入，并退出登录。"
              onClick={() => setLeaveOpen(true)}
            />
          ) : null}
        </div>
      </div>

      <Drawer open={leaveOpen} onOpenChange={setLeaveOpen}>
        <DrawerContent
          fitContent
          hideHandle
          className="mx-auto w-full max-w-[28rem]"
          overlayClassName="bg-black/40"
        >
          <DrawerHeader>
            <DrawerTitle>离开当前服务器？</DrawerTitle>
            <DrawerDescription className="mt-1.5">{leaveDescription}</DrawerDescription>
          </DrawerHeader>
          <DrawerFooter className="pt-4">
            <Button
              variant="outline"
              className="h-11 w-full border-destructive/50 text-destructive hover:bg-destructive/5"
              disabled={busy !== null}
              onClick={() => void leave()}
            >
              {busy === 'leave' ? <Loader2 className="size-4 animate-spin" /> : '离开当前服务器'}
            </Button>
            <Button
              variant="secondary"
              className="h-11 w-full"
              disabled={busy !== null}
              onClick={() => setLeaveOpen(false)}
            >
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </div>
  )
}

function LeaveCard({ description, onClick }: { description: string; onClick: () => void }) {
  return (
    <div className="overflow-hidden rounded-2xl border border-destructive/40 bg-background">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-4 px-5 py-4 text-left"
        onClick={onClick}
      >
        <span>
          <span className="block text-[17px] leading-6 text-destructive">离开当前服务器</span>
          <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
            {description}
          </span>
        </span>
        <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
      </button>
    </div>
  )
}
