import {
  AlertTriangle,
  Check,
  ChevronRight,
  Copy,
  ExternalLink,
  Loader2,
  RefreshCw,
  Square,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { ErrorDetailModal } from '@/components/error-detail-modal'
import { PageHeader } from '@/components/page-header'
import { Button, Switch } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { APP_ENV, siteOrigin } from '@/constants/env'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import {
  type ControlPlaneStatus,
  controlPlane,
  type DesktopSettings,
  type LocalServerStatus,
  type SharingStatus,
} from '@/services/control-plane'
import { ensureLocalComputerAccess, isLocalBusinessUrl } from '@/services/local-computer'
import {
  type ConfiguredComputerState,
  connectRemoteComputer,
  RemoteConnectError,
  readConfiguredComputer,
} from '@/services/remote-computer'
import { getServerUrl } from '@/services/server-url'
import { openLink } from '@/utils/open-link'
import { ENV_UNSUPPORTED_TEXT, isEnvUnsupported } from './env-unsupported'

/** 装不了时的官网安装指引（独立文档页；页面暂未上线时 404 允许）。 */
const INSTALL_GUIDE_URL =
  (siteOrigin(APP_ENV) || 'https://code.ezboti.com') + '/docs/install-windows/'

type Tone = 'ok' | 'warn' | 'bad' | 'idle'
type Mode = 'local' | 'remote'
type LocalState = 'running' | 'stopped' | 'not-installed' | 'installing' | 'starting' | 'failed'

interface Failure {
  summary: string
  /** 标题下的一句：这次操作哪一步没有发生。 */
  description: string
  detail: string
}
interface LocalFailure {
  kind: 'install' | 'start'
  detail: string
  /** 环境不支持托管 Docker：显示统一说明 + 安装指引，而不是一条泛化失败。 */
  envUnsupported?: boolean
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

function FailureBanner({ failure }: { failure: Pick<Failure, 'summary' | 'detail'> }) {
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

/**
 * 远程未接入卡片：已登录可写给一键接入，只读/未登录给配置码，失败按阶段给结论。
 *
 * 别人的同名电脑不给「手动配置」：B 不是 owner，拿不到 A 的配置码，那个按钮是死路。
 */
function ConnectPanel({
  user,
  busy,
  failure,
  onOneClick,
  onManual,
  onLogout,
}: {
  user: HumanUser | null
  busy: boolean
  failure: RemoteConnectError | null
  onOneClick: () => void
  onManual: () => void
  onLogout: () => void
}) {
  const readOnly = user?.isReadOnly === true
  const conflictOther = failure?.kind === 'conflict-other'
  const conflictMine = failure?.kind === 'conflict-mine'
  const owner = failure?.conflictOwner ?? '其他账号'
  const title = '这台电脑还没有接入'

  let description = '接入服务器后，服务器才能给这台电脑派任务。'
  let actions = (
    <Button variant="primary" size="lg" className="min-w-[120px]" onClick={onManual}>
      接入
    </Button>
  )

  if (busy) {
    description = ''
    actions = (
      <Button variant="primary" size="lg" disabled className="min-w-[120px]">
        <Loader2 className="size-4 animate-spin" />
        正在接入…
      </Button>
    )
  } else if (conflictOther) {
    description = `请退出当前账号，用「${owner}」的账号登录；或让「${owner}」删除这台电脑后再试。`
    actions = (
      <>
        <Button variant="primary" size="lg" className="min-w-[120px]" onClick={onLogout}>
          退出当前账号
        </Button>
        <Button variant="secondary" size="lg" className="min-w-[120px]" onClick={onOneClick}>
          重试
        </Button>
      </>
    )
  } else if (conflictMine) {
    description =
      '如果是这台电脑以前的记录，选「手动配置」，用它的配置码接入；不是的话，请先在服务器的「我的 → 电脑」里删除它，再重试。'
    actions = (
      <>
        <Button variant="primary" size="lg" className="min-w-[120px]" onClick={onOneClick}>
          重试
        </Button>
        <Button variant="secondary" size="lg" className="min-w-[120px]" onClick={onManual}>
          手动配置
        </Button>
      </>
    )
  } else if (failure?.kind === 'removed') {
    description = '电脑已被移除，重试会重新创建；也可以手动配置。'
    actions = (
      <>
        <Button variant="primary" size="lg" className="min-w-[120px]" onClick={onOneClick}>
          重试
        </Button>
        <Button variant="secondary" size="lg" className="min-w-[120px]" onClick={onManual}>
          手动配置
        </Button>
      </>
    )
  } else if (failure) {
    description = '用当前登录账号接入，不用再复制配置码。'
    actions = (
      <>
        <Button variant="primary" size="lg" className="min-w-[120px]" onClick={onOneClick}>
          重试
        </Button>
        <Button variant="secondary" size="lg" className="min-w-[120px]" onClick={onManual}>
          手动配置
        </Button>
      </>
    )
  } else if (user && !readOnly) {
    description = '用当前登录账号接入，不用再复制配置码。'
    actions = (
      <>
        <Button variant="primary" size="lg" className="min-w-[120px]" onClick={onOneClick}>
          一键接入
        </Button>
        <Button variant="secondary" size="lg" className="min-w-[120px]" onClick={onManual}>
          手动配置
        </Button>
      </>
    )
  } else if (readOnly) {
    description = '当前账号只有查看权限，不能添加电脑。请用管理员提供的配置码。'
    actions = (
      <Button variant="primary" size="lg" className="min-w-[120px]" onClick={onManual}>
        手动配置
      </Button>
    )
  }

  return (
    <>
      {failure ? (
        <FailureBanner failure={{ summary: failure.summary, detail: failure.detail }} />
      ) : null}
      <Card>
        <div className="px-5 py-8 text-center">
          <h2 className="text-[22px] font-bold leading-7 text-foreground">{title}</h2>
          {description ? (
            <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{description}</p>
          ) : null}
          <div className="mt-5 flex items-center justify-center gap-3">{actions}</div>
          {busy ? (
            <p className="mt-3 text-[13px] leading-5 text-muted-foreground">
              首次接入会安装接入器，可能需要几分钟。
            </p>
          ) : null}
        </div>
      </Card>
    </>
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
  // 服务没起时状态只能落到「规则缺失」；先说出真实原因，否则按提示重开会一直失败。
  if (!sharing.iphlpsvcRunning) {
    return 'Windows 的端口转发服务（IP Helper）没有运行，其他设备暂时连不上；启动该服务后再试。'
  }
  switch (sharing.state) {
    case 'ready':
      return null
    case 'rules-missing':
      return '共享规则缺失，关闭后再开启一次。'
    case 'port-taken':
      return '监听端口被占用，关闭后再开启会换一个端口。'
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
  // 明确的本机入口（setup 的「在本机创建服务器」）：意图优先于地址归属。
  // 装不了时更要留在这里，否则用户既装不了也看不到安装指引。
  if (explicit === 'local') return 'local'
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
  /** 已配置回读到的电脑（其他账号状态用于让 A 找到要删除的记录）。 */
  computer?: { name: string; id: number }
  /** 其他账号状态的归属显示名。 */
  owner?: string
}

function remoteView(
  status: ControlPlaneStatus,
  starting: boolean,
  configuredState: ConfiguredComputerState | null,
): RemoteView {
  if (configuredState?.kind === 'other-server') {
    const host = (() => {
      try {
        return status.server_url ? new URL(status.server_url).host : null
      } catch {
        return null
      }
    })()
    return {
      tone: 'warn',
      label: parseOutput(status.output).health === true ? '运行中 · 未接入' : '已停止',
      title: host ? `这台电脑接入了 ${host}` : '这台电脑接入了另一台服务器',
      description: host
        ? `要改接到当前服务器，请先离开当前服务器（会断开与 ${host} 的接入），再重新登录接入。`
        : '要改接到当前服务器，请先离开当前服务器，再重新登录接入。',
      action: null,
      linkState: 'offline',
    }
  }
  if (configuredState?.kind === 'other') {
    const owner = configuredState.owner ?? '其他账号'
    return {
      tone: 'warn',
      label: parseOutput(status.output).health === true ? '运行中 · 其他账号' : '已停止',
      title: '这台电脑已接入其他账号',
      description: `由「${owner}」接入，当前账号不能管理。要让「${owner}」继续用这台电脑，直接退出当前账号；要用你的账号接入，请让「${owner}」在服务器的「我的 → 电脑」里删除这台电脑，然后离开当前服务器，重新登录接入。`,
      action: null,
      linkState: 'online',
      computer: { name: configuredState.name, id: configuredState.id },
      owner: configuredState.owner ?? '其他账号',
    }
  }
  if (configuredState?.kind === 'removed') {
    return {
      tone: 'bad',
      label: '运行中 · 未接入',
      title: '这台电脑已被移除',
      description: '在服务器的「我的 → 电脑」里重新添加，拿到新配置码后，离开这里重新接入。',
      action: null,
      linkState: 'offline',
    }
  }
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
  const [connectFailure, setConnectFailure] = useState<RemoteConnectError | null>(null)
  const [configuredState, setConfiguredState] = useState<ConfiguredComputerState | null>(null)
  const [localFailure, setLocalFailure] = useState<LocalFailure | null>(null)
  const [leaveOpen, setLeaveOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const retryComputerIdRef = useRef<number | null>(null)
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

  // 已配置时回读电脑：先比 server_url，再 get 校验 owner；不在页面里猜。
  // 用 key + ref 只在配置身份变化时回读，不跟着 4 秒状态轮询重复 get。
  const configuredStatusRef = useRef(status)
  configuredStatusRef.current = status
  const configuredUserRef = useRef(appRuntime?.user ?? null)
  configuredUserRef.current = appRuntime?.user ?? null
  const configuredKey = `${status?.configured ? 1 : 0}|${status?.server_url ?? ''}|${status?.computer_id ?? ''}|${appRuntime?.user?.id ?? ''}|${appRuntime?.user?.isSuperAdmin ? 1 : 0}`
  useEffect(() => {
    if (!configuredKey) return
    const currentStatus = configuredStatusRef.current
    const currentUser = configuredUserRef.current
    const url = getServerUrl()
    if (!currentStatus?.configured || !url) {
      setConfiguredState(null)
      return
    }
    let cancelled = false
    setConfiguredState(null)
    void readConfiguredComputer({ status: currentStatus, serverUrl: url, user: currentUser })
      .then((next) => {
        if (!cancelled) setConfiguredState(next)
      })
      .catch(() => {
        if (!cancelled) setConfiguredState({ kind: 'unknown' })
      })
    return () => {
      cancelled = true
    }
  }, [configuredKey])

  useEffect(() => {
    if (status?.configured) setConnectFailure(null)
  }, [status?.configured])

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
      setLocalFailure({
        kind: 'install',
        detail: errorText(cause),
        envUnsupported: isEnvUnsupported(cause),
      })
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
      setLocalFailure({
        kind: 'start',
        detail: errorText(cause),
        envUnsupported: isEnvUnsupported(cause),
      })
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
      setFailure({
        summary: '停止失败',
        description: '服务可能还在运行。',
        detail: errorText(cause),
      })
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
      setFailure({
        summary: '重新接入失败',
        description: '接入状态可能没有变化。',
        detail: errorText(cause),
      })
    } finally {
      setBusy(null)
      void refreshStatus()
    }
  }, [refreshStatus])

  const connectOneClick = useCallback(async () => {
    if (busyRef.current) return
    const user = appRuntime?.user
    const url = getServerUrl()
    if (!user || !url) return
    busyRef.current = 'one-click'
    setBusy('one-click')
    setFailure(null)
    setConnectFailure(null)
    try {
      await connectRemoteComputer({
        serverUrl: url,
        user,
        computerId: retryComputerIdRef.current,
      })
      retryComputerIdRef.current = null
      await refreshStatus()
    } catch (cause) {
      if (cause instanceof RemoteConnectError) {
        retryComputerIdRef.current = cause.computerId
        setConnectFailure(cause)
        if (cause.kind === 'already-configured') void refreshStatus()
      } else {
        retryComputerIdRef.current = null
        setConnectFailure(
          new RemoteConnectError({
            kind: 'create',
            summary: '接入没有完成。',
            detail: errorText(cause),
          }),
        )
      }
    } finally {
      busyRef.current = null
      setBusy(null)
    }
  }, [appRuntime?.user, refreshStatus])

  const logoutToSwitchAccount = useCallback(async () => {
    if (busyRef.current) return
    busyRef.current = 'connect-logout'
    setBusy('connect-logout')
    setConnectFailure(null)
    try {
      await appRuntime?.logout()
      navigate('/home')
    } finally {
      busyRef.current = null
      setBusy(null)
    }
  }, [appRuntime, navigate])

  const startDaemon = useCallback(async () => {
    if (busyRef.current) return
    setBusy('daemon-start')
    setFailure(null)
    try {
      await controlPlane.startDaemon()
    } catch (cause) {
      setFailure({
        summary: '启动接入器失败',
        description: '接入器没有启动。',
        detail: errorText(cause),
      })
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
      setFailure({
        summary: '停止接入器失败',
        description: '接入器可能还在运行。',
        detail: errorText(cause),
      })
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
        setFailure({
          summary: '共享设置失败',
          description: '开关没有变化。',
          detail: errorText(cause),
        })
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
        setFailure({
          summary: '保存设置失败',
          description: '设置没有保存。',
          detail: errorText(cause),
        })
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
        setFailure({
          summary: '保存设置失败',
          description: '设置没有保存。',
          detail: errorText(cause),
        })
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
      setFailure({
        summary: '离开失败',
        description: '还在这台服务器上。',
        detail: errorText(cause),
      })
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
  // 装不了（缺 WSL2 / 默认发行版是 WSL1）：动作换成官网安装指引，不给注定失败的「安装并启动」。
  const cannotInstall = localServer.wsl?.available === false
  // 只看这次操作的结果：环境不支持时用统一说明 + 「查看安装指引」。
  const envUnsupported = localFailure?.envUnsupported === true
  const publicLabel = localServer.publicUrl
    ? urlIsLoopback(localServer.publicUrl) || localServer.localOnly
      ? '本机'
      : '局域网'
    : null
  const leaveDescription =
    mode === 'local'
      ? '会停止本机服务并退出登录。这台电脑上的数据不会删除。'
      : '会断开这台电脑与服务器的接入并退出登录。服务器上的数据不会删除。'
  const remote =
    mode === 'remote' ? remoteView(status, busy === 'daemon-start', configuredState) : null

  return (
    <div className="flex h-full flex-col bg-muted">
      {header}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl space-y-8 px-5 py-6">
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
                        cannotInstall ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            className="gap-1.5"
                            onClick={() => void openLink(INSTALL_GUIDE_URL)}
                          >
                            查看安装指引
                            <ExternalLink size={14} />
                          </Button>
                        ) : (
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() => void installLocal()}
                          >
                            安装并启动
                          </Button>
                        )
                      ) : localState === 'failed' ? (
                        cannotInstall ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            className="gap-1.5"
                            onClick={() => void openLink(INSTALL_GUIDE_URL)}
                          >
                            查看安装指引
                            <ExternalLink size={14} />
                          </Button>
                        ) : envUnsupported ? (
                          <div className="flex items-center gap-2">
                            {/* 修好环境后不用重启 App：按这次失败的动作重试。 */}
                            <Button
                              variant="primary"
                              size="sm"
                              disabled={busy !== null}
                              onClick={() =>
                                void (localFailure?.kind === 'install'
                                  ? installLocal()
                                  : startLocal())
                              }
                            >
                              重试
                            </Button>
                            <Button
                              variant="secondary"
                              size="sm"
                              className="gap-1.5"
                              onClick={() => void openLink(INSTALL_GUIDE_URL)}
                            >
                              查看安装指引
                              <ExternalLink size={14} />
                            </Button>
                          </div>
                        ) : (
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={busy !== null}
                            onClick={() =>
                              void (localFailure?.kind === 'install'
                                ? installLocal()
                                : startLocal())
                            }
                          >
                            重试
                          </Button>
                        )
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
                          ? cannotInstall
                            ? localServer.guidance
                            : '服务装在这台电脑上，任务和数据也保存在这里。'
                          : localState === 'stopped'
                            ? '启动后，就能在这台电脑上使用艺爪编程，其他设备也能连。'
                            : localState === 'installing'
                              ? '正在准备运行环境…'
                              : localState === 'starting'
                                ? '正在启动服务…'
                                : localState === 'failed'
                                  ? envUnsupported
                                    ? ENV_UNSUPPORTED_TEXT
                                    : localFailure?.kind === 'install'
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
                      {localState === 'failed' && localFailure && !envUnsupported ? (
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
                  {remote.computer ? (
                    <Row label="电脑">
                      <span className="text-scroll max-w-[280px] text-[15px] leading-6 text-foreground">
                        {remote.computer.name}
                      </span>
                      <span className="text-[13px] leading-5 text-muted-foreground">
                        编号 {remote.computer.id}
                      </span>
                    </Row>
                  ) : null}
                  <Row label="服务器">
                    <Mono>{status.server_url ?? '—'}</Mono>
                    {status.server_url ? <CopyButton value={status.server_url} /> : null}
                  </Row>
                  {remote.owner ? (
                    <Row label="账号">
                      <span className="text-[15px] leading-6 text-foreground">{remote.owner}</span>
                    </Row>
                  ) : null}
                  <Row label="版本">
                    <Mono>{status.daemon_build_id ?? '—'}</Mono>
                  </Row>
                  {remote.owner ? (
                    <div className="flex flex-col gap-2 px-5 py-4">
                      <Button variant="secondary" onClick={() => void logoutToSwitchAccount()}>
                        退出当前账号
                      </Button>
                      <p className="text-[13px] leading-5 text-muted-foreground">
                        只退出登录，不卸载接入器；管理员登录后仍是已接入。
                      </p>
                    </div>
                  ) : null}
                </Card>
              ) : null}

              {remote &&
              !remote.owner &&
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
            <ConnectPanel
              user={appRuntime?.user ?? null}
              busy={busy === 'one-click'}
              failure={connectFailure}
              onOneClick={() => void connectOneClick()}
              onManual={() => navigate('/desktop/connect')}
              onLogout={() => void logoutToSwitchAccount()}
            />
          )}

          <Section title="帮助与支持">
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
              <LinkRow
                label="帮助中心"
                description="安装、使用与常见问题"
                onClick={() => navigate('/help')}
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

      <ErrorDetailModal
        open={failure !== null}
        onClose={() => setFailure(null)}
        title={failure?.summary ?? ''}
        description={failure?.description ?? ''}
        detail={failure?.detail ?? ''}
        copyText={failure ? `【艺爪编程】${failure.summary}\n${failure.detail}` : ''}
      />

      <Modal
        open={leaveOpen}
        onOpenChange={setLeaveOpen}
        variant="confirm"
        busy={busy !== null}
        title="离开当前服务器？"
        description={leaveDescription}
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              disabled={busy !== null}
              onClick={() => void leave()}
            >
              {busy === 'leave' ? <Loader2 className="size-4 animate-spin" /> : '离开当前服务器'}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={busy !== null}
              onClick={() => setLeaveOpen(false)}
            >
              取消
            </Button>
          </>
        }
      />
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
