import { Loader2 } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Switch,
} from '@/components/ui'
import { DialogDescription } from '@/components/ui/dialog'
import { useClipboard } from '@/hooks/use-clipboard'
import { buildId } from '@/lib/build-id'
import { errorText } from '@/lib/sdk'
import { saveLocalText } from '@/plugins/file-download'
import {
  type ControlPlaneStatus,
  controlPlane,
  type HostSettings,
  type LocalServerStatus,
  listenLocalServerLog,
  type SharingState,
  type SharingStatus,
  type UpdateStatus,
} from '@/services/control-plane'
import { getServerUrl } from '@/services/server-url'
import { buildLogExportText, logExportFilename } from './log-export'
import {
  clearRemovedInSession,
  markRemovedInSession,
  readRemovedInSession,
} from './removed-session'

interface DaemonOutput {
  health?: boolean
  taskState?: string
}

type SectionKey = 'system' | 'update' | 'config' | 'logs'
type Notice = { kind: 'ok' | 'error'; text: string }
type Busy = { section: SectionKey; label: string }

type ActionDialog =
  | { kind: 'progress'; title: string }
  | { kind: 'failure'; title: string; summary: string; detail: string }

/** 页面四态：读取中 / 读取失败 / 未配置 / 已配置（已配置再按守护进程状态细分）。 */
type PageState = 'loading' | 'failed' | 'unconfigured' | 'ready'
type DaemonState = 'running' | 'starting' | 'stopped'

function parseOutput(output: string): DaemonOutput {
  if (!output) return {}
  try {
    return JSON.parse(output) as DaemonOutput
  } catch {
    return {}
  }
}

function daemonState(output: DaemonOutput): DaemonState {
  if (output.health === true) return 'running'
  if (output.taskState === 'Running') return 'starting'
  return 'stopped'
}

function connectionText(
  runtime: DaemonState,
  registerState: string | null | undefined,
  removed: boolean,
): string {
  if (runtime === 'starting') return '正在启动…'
  if (runtime === 'stopped') return removed ? '已被移除（服务已停止）' : '未连接（服务已停止）'
  if (removed) return registerState === 'deleting' ? '正在断开…' : '已被移除'
  switch (registerState) {
    case 'registered':
      return '已连接'
    case 'registering':
      return '正在连接…'
    case 'retrying':
      return '未连接，正在自动重试'
    case 'blocked':
      return '连接被拒绝，请重新配置'
    case 'superseded':
      return '这台电脑已在另一处运行'
    case 'deleting':
      return '正在断开…'
    case 'deleted':
      return '已被移除'
    default:
      return '未连接'
  }
}

function permissionText(elevated: boolean | null, adminMode: boolean): string {
  if (elevated === true) return '管理员'
  if (elevated === false) return adminMode ? '受限' : '标准'
  return '—'
}

/** 共享未就绪时给用户的一句话；ready 与 off 不占这一行。 */
function sharingStateText(state: SharingState): string | null {
  switch (state) {
    case 'starting':
      return '服务端正在启动，稍等几秒。'
    case 'wsl-stopped':
      return '本机服务端已随 WSL 停止，启动服务端就能恢复。'
    case 'relay-missing':
      return '转发未就绪（服务端没接管环回）。关闭共享后重启服务端，再重新开启。'
    case 'rules-missing':
      return '转发规则没建好，关闭后再打开共享即可重建。'
    case 'port-taken':
      return '端口被别的程序占用，其他设备连不上。'
    case 'firewall-missing':
      return '被防火墙拦截，其他设备连不上。关闭再打开共享可重新授权。'
    case 'unknown':
      return '读不到共享状态，请稍后重试。'
    default:
      return null
  }
}

/** 正常过渡态用次要色，真故障才用警示色。 */
function sharingStateTone(state: SharingState): string {
  return state === 'starting' || state === 'wsl-stopped'
    ? 'text-muted-foreground'
    : 'text-destructive'
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right">{children}</span>
    </div>
  )
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-border bg-background p-4">
      <h2 className="mb-2 text-sm font-semibold">{title}</h2>
      {children}
    </section>
  )
}

function NoticeLine({ notice }: { notice: Notice }) {
  return (
    <p
      className={'mt-2 text-sm ' + (notice.kind === 'ok' ? 'text-green-600' : 'text-destructive')}
      role="status"
    >
      {notice.text}
    </p>
  )
}

/**
 * 错误框：中文摘要 + 原始错误（限高滚动）+ 右上角复制。
 * 弹窗与卡片内联共用，保证位置与行为一致。
 */
function ErrorBox({
  summary,
  detail,
  onRetry,
}: {
  summary: string
  detail: string
  onRetry?: () => void
}) {
  const { copy, copied } = useClipboard()
  return (
    <div className="rounded-lg border border-destructive/40 bg-destructive/5 p-3">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm text-destructive">{summary}</p>
        <Button
          variant="ghost"
          size="sm"
          aria-label="复制错误信息"
          onClick={() => void copy(detail)}
        >
          {copied ? '已复制' : '复制'}
        </Button>
      </div>
      <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-xs leading-5 text-destructive">
        {detail}
      </pre>
      {onRetry ? (
        <Button variant="secondary" size="sm" className="mt-3" onClick={onRetry}>
          重试
        </Button>
      ) : null}
    </div>
  )
}

/** 控制面「本机」：与业务 Server/登录互不耦合。 */
export function ControlPanel() {
  const appRuntime = useOptionalAppRuntime()
  const navigate = useNavigate()
  const [serverUrl] = useState(() => getServerUrl())
  const [changingServer, setChangingServer] = useState(false)
  const [changeServerError, setChangeServerError] = useState<string | null>(null)
  const [status, setStatus] = useState<ControlPlaneStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [hostSettings, setHostSettings] = useState<HostSettings | null>(null)
  const [hostSettingsError, setHostSettingsError] = useState<string | null>(null)
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [availableVersion, setAvailableVersion] = useState<string | null>(null)
  const [downloadedVersion, setDownloadedVersion] = useState<string | null>(null)
  const [config, setConfig] = useState('')
  const [notices, setNotices] = useState<Partial<Record<SectionKey, Notice>>>({})
  const [busy, setBusy] = useState<Busy | null>(null)
  const [dialog, setDialog] = useState<ActionDialog | null>(null)
  const [quitOpen, setQuitOpen] = useState(false)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [removed, setRemoved] = useState(() => readRemovedInSession())
  const [configOpen, setConfigOpen] = useState(() => readRemovedInSession())
  const [localServer, setLocalServer] = useState<LocalServerStatus | null>(null)
  const [localServerError, setLocalServerError] = useState<string | null>(null)
  const [serverLog, setServerLog] = useState<string[]>([])
  const [installing, setInstalling] = useState(false)
  const [installError, setInstallError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [startError, setStartError] = useState<string | null>(null)
  const [sharing, setSharing] = useState<SharingStatus | null>(null)
  // 忙碌文案本身就是状态：开启要等环回就绪（最多 30 秒），关掉时只需一句「正在关闭」。
  const [sharingBusy, setSharingBusy] = useState<string | null>(null)
  const [sharingError, setSharingError] = useState<string | null>(null)
  const sharingBusyRef = useRef(false)
  const installingRef = useRef(false)
  const startingRef = useRef(false)
  const serverLogRef = useRef<HTMLPreElement | null>(null)
  const { copy, copied } = useClipboard()

  const dialogRef = useRef<ActionDialog | null>(null)
  dialogRef.current = dialog
  const busyRef = useRef<Busy | null>(null)
  busyRef.current = busy

  const setNotice = useCallback((section: SectionKey, notice: Notice | null) => {
    setNotices((current) => ({ ...current, [section]: notice ?? undefined }))
  }, [])

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await controlPlane.status())
      setStatusError(null)
    } catch (error) {
      setStatus(null)
      setStatusError(errorText(error))
    }
  }, [])

  const refreshHostSettings = useCallback(async () => {
    try {
      setHostSettings(await controlPlane.hostSettings())
      setHostSettingsError(null)
    } catch (error) {
      setHostSettingsError(errorText(error))
    }
  }, [])

  const refreshUpdate = useCallback(async () => {
    try {
      const value = await controlPlane.updateStatus()
      setUpdate(value)
      if (value.pendingVersion) setDownloadedVersion(value.pendingVersion)
      setUpdateError(null)
    } catch (error) {
      setUpdateError(errorText(error))
    }
  }, [])

  const refreshSharing = useCallback(async () => {
    try {
      setSharing(await controlPlane.sharingStatus())
    } catch {
      setSharing(null)
    }
  }, [])

  const refreshLocalServer = useCallback(async () => {
    try {
      setLocalServer(await controlPlane.localServerStatus())
      setLocalServerError(null)
    } catch (error) {
      setLocalServer(null)
      setLocalServerError(errorText(error))
    }
  }, [])

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshStatus(), refreshHostSettings(), refreshUpdate()])
  }, [refreshStatus, refreshHostSettings, refreshUpdate])

  useEffect(() => {
    void refreshAll()
    const timer = window.setInterval(() => {
      if (!busyRef.current && !dialogRef.current && !document.hidden) void refreshAll()
    }, 4000)
    return () => window.clearInterval(timer)
  }, [refreshAll])

  // 本机服务端状态变化少，而且每次都要起 WSL 子进程：15 秒查一次，安装中不查。
  useEffect(() => {
    void refreshLocalServer()
    void refreshSharing()
    const timer = window.setInterval(() => {
      if (installingRef.current || document.hidden) return
      void refreshLocalServer()
      if (!sharingBusyRef.current) void refreshSharing()
    }, 15000)
    return () => window.clearInterval(timer)
  }, [refreshLocalServer, refreshSharing])

  const startLocalServer = useCallback(async () => {
    if (startingRef.current) return
    startingRef.current = true
    setStarting(true)
    setStartError(null)
    try {
      setLocalServer(await controlPlane.localServerStart())
    } catch (error) {
      setStartError(errorText(error))
    } finally {
      startingRef.current = false
      setStarting(false)
      await refreshLocalServer()
    }
  }, [refreshLocalServer])

  useEffect(() => {
    let unlisten: (() => void) | undefined
    let disposed = false
    void listenLocalServerLog((line) => {
      setServerLog((current) => [...current.slice(-400), line])
    }).then((stop) => {
      if (disposed) stop()
      else unlisten = stop
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [])

  useEffect(() => {
    if (serverLog.length === 0) return
    const element = serverLogRef.current
    if (element) element.scrollTop = element.scrollHeight
  }, [serverLog])

  // 打开管理界面：把本机地址设为当前服务器并切到任务页；未初始化/未登录由启动判定接管。
  const openLocalServer = useCallback(
    (url: string | null) => {
      if (!url) return
      appRuntime?.handleSetupComplete(url)
      navigate('/home')
    },
    [appRuntime, navigate],
  )

  const toggleSharing = useCallback(
    async (next: boolean) => {
      if (sharingBusyRef.current) return
      sharingBusyRef.current = true
      // 不写秒数：30 秒只是启动等待；提权那一步在 UAC 未决时没有上界（实测 >136 秒），写具体数字会误导。
      setSharingBusy(next ? '正在等待服务端启动…' : '正在关闭共享…')
      setSharingError(null)
      try {
        setSharing(next ? await controlPlane.enableSharing() : await controlPlane.disableSharing())
      } catch (error) {
        setSharingError(errorText(error))
        await refreshSharing()
      } finally {
        sharingBusyRef.current = false
        setSharingBusy(null)
      }
    },
    [refreshSharing],
  )

  const startIpHelper = useCallback(async () => {
    if (sharingBusyRef.current) return
    sharingBusyRef.current = true
    setSharingBusy('正在启动系统转发服务…')
    setSharingError(null)
    try {
      setSharing(await controlPlane.startIpHelper())
    } catch (error) {
      setSharingError(errorText(error))
    } finally {
      sharingBusyRef.current = false
      setSharingBusy(null)
    }
  }, [])

  const installLocalServer = useCallback(async () => {
    if (installingRef.current) return
    installingRef.current = true
    setInstalling(true)
    setServerLog([])
    setInstallError(null)
    try {
      setLocalServer(await controlPlane.localServerInstall())
    } catch (error) {
      setInstallError(errorText(error))
    } finally {
      installingRef.current = false
      setInstalling(false)
      await refreshLocalServer()
    }
  }, [refreshLocalServer])

  useEffect(() => {
    const registerState = status?.register_state
    if (registerState === 'deleting' || registerState === 'deleted') {
      markRemovedInSession()
      setRemoved(true)
      setConfigOpen(true)
      setNotice('config', null)
    } else if (registerState === 'registered') {
      clearRemovedInSession()
      setRemoved(false)
      if (removed) setConfigOpen(false)
    }
  }, [status?.register_state, removed, setNotice])

  /** 长动作：进度弹窗（不可关闭）→ 成功自动关闭 / 失败换成错误弹窗。 */
  const runLongAction = useCallback(
    async (options: {
      progress: string
      failureTitle: string
      failureSummary: string
      action: () => Promise<unknown>
    }): Promise<boolean> => {
      if (dialogRef.current || busyRef.current) return false
      setDialog({ kind: 'progress', title: options.progress })
      try {
        await options.action()
        setDialog(null)
        return true
      } catch (error) {
        setDialog({
          kind: 'failure',
          title: options.failureTitle,
          summary: options.failureSummary,
          detail: errorText(error),
        })
        return false
      }
    },
    [],
  )

  const runLifecycle = useCallback(
    async (action: 'start' | 'stop' | 'restart') => {
      const labels = {
        start: {
          progress: '正在启动守护进程…',
          failureTitle: '启动失败',
          failureSummary: '守护进程没有启动成功。',
        },
        stop: {
          progress: '正在停止守护进程…',
          failureTitle: '停止失败',
          failureSummary: '守护进程没有停止成功。',
        },
        restart: {
          progress: '正在重启守护进程…',
          failureTitle: '重启失败',
          failureSummary: '守护进程没有重启成功。',
        },
      }[action]
      const call = () =>
        action === 'start'
          ? controlPlane.startDaemon()
          : action === 'stop'
            ? controlPlane.stopDaemon()
            : controlPlane.restartDaemon()
      const ok = await runLongAction({ ...labels, action: call })
      if (ok) await refreshAll()
    },
    [runLongAction, refreshAll],
  )

  const saveConfig = useCallback(async () => {
    const code = config.trim()
    if (!code) return
    const ok = await runLongAction({
      progress: '正在保存配置…',
      failureTitle: '保存配置失败',
      failureSummary: '配置码没有保存成功。',
      action: () => controlPlane.saveConfig(code),
    })
    if (ok) {
      setConfig('')
      clearRemovedInSession()
      setRemoved(false)
      setConfigOpen(false)
      setNotice('config', { kind: 'ok', text: '配置已保存，守护进程已重启。' })
      await refreshAll()
    }
  }, [config, runLongAction, setNotice, refreshAll])

  const quit = useCallback(async () => {
    setQuitOpen(false)
    await runLongAction({
      progress: '正在退出…',
      failureTitle: '退出失败',
      failureSummary: '没有退出成功。',
      action: () => controlPlane.quitDaemon(),
    })
  }, [runLongAction])

  const checkUpdate = useCallback(async () => {
    if (busyRef.current || dialogRef.current) return
    setBusy({ section: 'update', label: '正在检查更新…' })
    setNotice('update', null)
    try {
      const result = await controlPlane.checkUpdate()
      setAvailableVersion(result.availableVersion)
      if (!result.availableVersion) setNotice('update', { kind: 'ok', text: '已是最新版本' })
      await refreshUpdate()
    } catch (error) {
      setNotice('update', { kind: 'error', text: '检查更新失败：' + errorText(error) })
    } finally {
      setBusy(null)
    }
  }, [setNotice, refreshUpdate])

  const downloadUpdate = useCallback(async () => {
    if (busyRef.current || dialogRef.current) return
    setBusy({ section: 'update', label: '正在下载更新…' })
    setNotice('update', null)
    try {
      const result = await controlPlane.downloadUpdate()
      setAvailableVersion(null)
      setDownloadedVersion(result.version)
      await refreshUpdate()
    } catch (error) {
      setNotice('update', { kind: 'error', text: '下载更新失败：' + errorText(error) })
    } finally {
      setBusy(null)
    }
  }, [setNotice, refreshUpdate])

  const installUpdate = useCallback(async () => {
    setUpdateOpen(false)
    await runLongAction({
      progress: '正在安装更新…',
      failureTitle: '安装更新失败',
      failureSummary: '更新没有安装成功。',
      action: () => controlPlane.applyUpdate(),
    })
  }, [runLongAction])

  const exportLogs = useCallback(async () => {
    if (busyRef.current || dialogRef.current) return
    setBusy({ section: 'logs', label: '正在导出…' })
    setNotice('logs', null)
    try {
      const exported = await controlPlane.readLogs()
      if (exported.files.length === 0) {
        setNotice('logs', { kind: 'error', text: '没有找到日志文件。' })
        return
      }
      const now = new Date()
      const text = buildLogExportText(exported, {
        desktopBuildId: buildId,
        daemonBuildId: status?.daemon_build_id,
        now,
      })
      const saved = await saveLocalText(text, logExportFilename(now))
      if (saved) setNotice('logs', { kind: 'ok', text: '已导出 ' + saved })
    } catch (error) {
      setNotice('logs', { kind: 'error', text: '导出失败：' + errorText(error) })
    } finally {
      setBusy(null)
    }
  }, [setNotice, status])

  const toggleKeepAwake = useCallback(
    async (enabled: boolean) => {
      if (busyRef.current || dialogRef.current) return
      setBusy({ section: 'system', label: '' })
      setNotice('system', null)
      try {
        await controlPlane.setKeepAwake(enabled)
        await refreshHostSettings()
      } catch (error) {
        setNotice('system', { kind: 'error', text: '保存失败：' + errorText(error) })
        await refreshHostSettings()
      } finally {
        setBusy(null)
      }
    },
    [setNotice, refreshHostSettings],
  )

  const toggleRunAsAdmin = useCallback(
    async (enabled: boolean) => {
      if (busyRef.current || dialogRef.current) return
      setBusy({ section: 'system', label: '' })
      setNotice('system', null)
      try {
        await controlPlane.setRunAsAdmin(enabled)
        await refreshHostSettings()
        await refreshStatus()
      } catch (error) {
        setNotice('system', { kind: 'error', text: '保存失败：' + errorText(error) })
        await refreshHostSettings()
      } finally {
        setBusy(null)
      }
    },
    [setNotice, refreshHostSettings, refreshStatus],
  )

  const output = parseOutput(status?.output ?? '')
  const configured = status?.configured === true
  const pageState: PageState = statusError
    ? 'failed'
    : !status
      ? 'loading'
      : configured
        ? 'ready'
        : 'unconfigured'
  const runtime = daemonState(output)
  const registerState = status?.register_state
  const removedState = removed || registerState === 'deleting' || registerState === 'deleted'
  const connection = connectionText(runtime, registerState, removedState)
  const adminMode = hostSettings?.runAsAdmin === true
  const actionsDisabled = busy !== null || dialog !== null

  const renderConfigCard = (title: string, description: string) => (
    <Card title={title}>
      <p className="mb-3 text-xs leading-relaxed text-muted-foreground">{description}</p>
      <Input
        value={config}
        onChange={(event) => setConfig(event.target.value)}
        placeholder="粘贴配置码（beecodeai_ 开头）"
        autoComplete="off"
        spellCheck={false}
        disabled={actionsDisabled}
      />
      <Button
        variant="primary"
        className="mt-3 w-full"
        disabled={actionsDisabled || config.trim().length === 0}
        onClick={() => void saveConfig()}
      >
        保存并重启
      </Button>
    </Card>
  )

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-5">
        <header>
          <h1 className="text-lg font-semibold">本机</h1>
          <p className="mt-1 text-sm text-muted-foreground">这台电脑上的艺爪编程服务</p>
        </header>
        {serverUrl ? (
          <div className="flex items-center gap-2 border-b border-border pb-3 text-sm text-muted-foreground">
            <span className="shrink-0">当前服务器</span>
            <span className="text-scroll text-foreground">{serverUrl}</span>
            <button
              type="button"
              className="ml-auto shrink-0 text-primary disabled:opacity-50"
              disabled={changingServer}
              onClick={() => {
                if (changingServer || !appRuntime) return
                setChangingServer(true)
                setChangeServerError(null)
                void appRuntime
                  .changeServer()
                  .then(() => navigate('/home'))
                  .catch((cause: unknown) => {
                    setChangeServerError(errorText(cause))
                    setChangingServer(false)
                  })
              }}
            >
              {changingServer ? '更换中…' : '更换服务器'}
            </button>
          </div>
        ) : null}
        {changeServerError ? (
          <p role="alert" className="text-sm text-destructive">
            {changeServerError}
          </p>
        ) : null}

        <Card title="本机服务端">
          <p className="mb-3 text-xs leading-relaxed text-muted-foreground">
            装在这台电脑上，任务和数据都在本机。第一次安装通常需要几分钟。
          </p>
          {localServerError ? (
            <ErrorBox
              summary="读取本机服务端状态失败。"
              detail={localServerError}
              onRetry={() => void refreshLocalServer()}
            />
          ) : !localServer ? (
            <p className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              读取中…
            </p>
          ) : (
            <>
              {localServer.wsl ? (
                <Row label="WSL">
                  {localServer.wsl.available ? localServer.wsl.distro : '未安装'}
                </Row>
              ) : null}
              <Row label="Docker">
                {localServer.wsl?.stopped
                  ? '未运行'
                  : !localServer.docker.found
                    ? '未安装'
                    : localServer.docker.running
                      ? '可用'
                      : '未运行'}
              </Row>
              <Row label="状态">
                {starting
                  ? '正在启动…'
                  : installing
                    ? '正在安装…'
                    : localServer.wsl?.stopped
                      ? '已随 WSL 停止'
                      : localServer.installed
                        ? localServer.running
                          ? '运行中'
                          : '已安装，未运行'
                        : '未安装'}
              </Row>
              {localServer.installed && localServer.serverBuildId ? (
                <Row label="服务端版本">{localServer.serverBuildId}</Row>
              ) : null}
              {localServer.installed &&
              localServer.bootstrapCode &&
              localServer.initialized === false ? (
                <>
                  <Row label="登录码">
                    <span className="font-mono tracking-wider">{localServer.bootstrapCode}</span>
                  </Row>
                  <div className="mt-2 flex items-start gap-2">
                    <p className="min-w-0 flex-1 text-xs leading-relaxed text-muted-foreground">
                      第一次打开管理界面时填这个登录码，设置管理员后失效。
                    </p>
                    <Button
                      variant="secondary"
                      size="sm"
                      className="shrink-0"
                      onClick={() => void copy(localServer.bootstrapCode ?? '')}
                    >
                      {copied ? '已复制' : '复制'}
                    </Button>
                  </div>
                </>
              ) : null}
              {!localServer.ready && !installing && !localServer.installed ? (
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  {localServer.guidance || localServer.docker.detail}
                </p>
              ) : null}
              {localServer.ready &&
              !localServer.installed &&
              !localServer.docker.found &&
              !installing ? (
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  WSL 里还没有 Docker，安装时会自动装好。
                </p>
              ) : null}
              {localServer.installed && !localServer.running && !installing ? (
                <p className="mt-3 text-sm leading-relaxed text-muted-foreground">
                  服务端没有在运行。启动通常需要几秒到几十秒。
                </p>
              ) : null}
              {localServer.error ? (
                <p className="mt-2 text-sm leading-relaxed text-destructive">{localServer.error}</p>
              ) : null}
              {installing ? (
                <div className="mt-3">
                  <p
                    className="flex items-center gap-2 text-sm text-muted-foreground"
                    role="status"
                  >
                    <Loader2 size={14} className="animate-spin" />
                    正在安装，请不要关闭窗口。
                  </p>
                  <pre
                    ref={serverLogRef}
                    className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-muted/50 p-3 font-mono text-xs leading-5"
                  >
                    {serverLog.length > 0 ? serverLog.join('\n') : '正在准备…'}
                  </pre>
                </div>
              ) : null}
              {installError ? (
                <div className="mt-3">
                  <ErrorBox
                    summary="安装没有完成。"
                    detail={installError}
                    onRetry={() => void installLocalServer()}
                  />
                </div>
              ) : null}
              {startError ? (
                <div className="mt-3">
                  <ErrorBox
                    summary="启动没有完成。"
                    detail={startError}
                    onRetry={() => void startLocalServer()}
                  />
                </div>
              ) : null}
              {/* 共享开着时这句是错的（其他设备能连），跟着一起收起；macOS 没有开关，照旧显示。 */}
              {localServer.installed && localServer.localOnly && !sharing?.enabled ? (
                <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
                  只有这台电脑能访问。
                  {sharing?.visible && !sharing.enabled
                    ? '打开下面的「允许其他设备访问」，其他设备就能连上来。'
                    : null}
                </p>
              ) : null}
              {!installing && !starting ? (
                <div className="mt-3 flex gap-2">
                  {localServer.wsl?.stopped ? (
                    <Button
                      variant="primary"
                      className="w-full"
                      disabled={actionsDisabled}
                      onClick={() => void startLocalServer()}
                    >
                      启动
                    </Button>
                  ) : localServer.installed ? (
                    localServer.running ? (
                      <Button
                        variant="primary"
                        className="w-full"
                        disabled={actionsDisabled || !localServer.publicUrl}
                        onClick={() => {
                          openLocalServer(localServer.publicUrl)
                        }}
                      >
                        打开管理界面
                      </Button>
                    ) : (
                      <>
                        <Button
                          variant="primary"
                          className="flex-1"
                          disabled={actionsDisabled}
                          onClick={() => void startLocalServer()}
                        >
                          启动
                        </Button>
                        <Button
                          variant="secondary"
                          className="shrink-0"
                          disabled={actionsDisabled}
                          onClick={() => void installLocalServer()}
                        >
                          重新安装
                        </Button>
                      </>
                    )
                  ) : localServer.ready ? (
                    <Button
                      variant="primary"
                      className="w-full"
                      disabled={actionsDisabled}
                      onClick={() => void installLocalServer()}
                    >
                      一键安装
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      className="w-full"
                      disabled={actionsDisabled}
                      onClick={() => void refreshLocalServer()}
                    >
                      重新检测
                    </Button>
                  )}
                </div>
              ) : null}
              {sharing?.visible ? (
                <>
                  <div className="my-3 border-t border-border" />
                  <div className="flex items-start justify-between gap-4">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">允许其他设备访问</p>
                      <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                        开启后，同一网络、VPN 或 Tailscale 里的设备可以打开这个服务端。
                      </p>
                    </div>
                    <Switch
                      checked={sharing.enabled}
                      disabled={actionsDisabled || sharingBusy !== null}
                      onCheckedChange={(next) => void toggleSharing(next)}
                    />
                  </div>
                  <Row label="其他设备访问">
                    {sharing.state === 'unknown'
                      ? '读不到共享状态'
                      : !sharing.enabled
                        ? '未开启'
                        : sharing.state === 'ready'
                          ? '已配置'
                          : '已开启，但没就绪'}
                  </Row>
                  {(sharing.enabled || sharing.state === 'unknown') &&
                  sharing.state !== 'ready' &&
                  sharingStateText(sharing.state) ? (
                    <p
                      className={`mt-2 text-sm leading-relaxed ${sharingStateTone(sharing.state)}`}
                    >
                      {sharingStateText(sharing.state)}
                    </p>
                  ) : null}
                  {sharing.state === 'unknown' && sharing.error ? (
                    <p className="mt-2 text-xs leading-relaxed text-destructive">{sharing.error}</p>
                  ) : null}
                  {sharing.enabled && sharing.state === 'ready' && sharing.lanUrl ? (
                    <Row label="其他设备用">
                      <span className="font-mono text-xs">{sharing.lanUrl}</span>
                    </Row>
                  ) : null}
                  {sharing.enabled && sharing.blockedByRule ? (
                    <p className="mt-2 text-sm text-destructive">
                      防火墙里有针对本程序的阻止规则，其他设备可能连不上。
                    </p>
                  ) : null}
                  {!sharing.iphlpsvcRunning ? (
                    <div className="mt-2 flex items-center justify-between gap-3">
                      <p className="min-w-0 text-sm text-muted-foreground">
                        系统转发服务（IP Helper）没有运行。
                      </p>
                      <Button
                        variant="secondary"
                        size="sm"
                        className="shrink-0"
                        disabled={actionsDisabled || sharingBusy !== null}
                        onClick={() => void startIpHelper()}
                      >
                        启动
                      </Button>
                    </div>
                  ) : null}
                  {sharingBusy ? (
                    <p
                      className="mt-2 flex items-center gap-2 text-sm text-muted-foreground"
                      role="status"
                    >
                      <Loader2 size={14} className="animate-spin" />
                      {sharingBusy}
                    </p>
                  ) : null}
                  {sharingError ? (
                    <div className="mt-2">
                      <ErrorBox summary="共享没有切换成功。" detail={sharingError} />
                    </div>
                  ) : null}
                </>
              ) : null}
            </>
          )}
        </Card>

        {pageState === 'loading' ? (
          <Card title="运行状态">
            <p className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
              <Loader2 size={14} className="animate-spin" />
              读取中…
            </p>
          </Card>
        ) : null}

        {pageState === 'failed' ? (
          <Card title="运行状态">
            <ErrorBox
              summary="读取本机状态失败。"
              detail={statusError ?? ''}
              onRetry={() => void refreshAll()}
            />
          </Card>
        ) : null}

        {pageState === 'unconfigured' ? (
          <Card title="版本">
            <Row label="守护进程版本">{status?.daemon_build_id ?? '—'}</Row>
            <Row label="桌面版本">{buildId ?? '开发构建'}</Row>
          </Card>
        ) : null}

        {pageState === 'unconfigured'
          ? renderConfigCard(
              '配置码',
              '还没有连接到服务器。粘贴从网页复制的配置码，保存后守护进程会连接服务器。',
            )
          : null}

        {pageState === 'ready' ? (
          <Card title="运行状态">
            <Row label="守护进程">
              {runtime === 'running' ? '运行中' : runtime === 'starting' ? '正在启动' : '已停止'}
            </Row>
            <Row label="服务器连接">{connection}</Row>
            <Row label="服务器地址">{status?.server_url ?? '—'}</Row>
            <Row label="电脑编号">{status?.computer_id ? String(status.computer_id) : '—'}</Row>
            <Row label="守护进程版本">{status?.daemon_build_id ?? '—'}</Row>
            <Row label="桌面版本">{buildId ?? '开发构建'}</Row>
            {hostSettings?.supported ? (
              <Row label="运行权限">{permissionText(status?.elevated ?? null, adminMode)}</Row>
            ) : null}
            {!removedState || (registerState !== 'deleting' && runtime === 'running') ? (
              <>
                <div className="my-3 border-t border-border" />
                <div className="flex gap-2">
                  {removedState ? (
                    <Button
                      variant="secondary"
                      className="flex-1"
                      disabled={actionsDisabled}
                      onClick={() => void runLifecycle('stop')}
                    >
                      停止
                    </Button>
                  ) : (
                    <>
                      <Button
                        variant="secondary"
                        className="flex-1"
                        disabled={actionsDisabled}
                        onClick={() => void runLifecycle(runtime === 'stopped' ? 'start' : 'stop')}
                      >
                        {runtime === 'stopped' ? '启动' : '停止'}
                      </Button>
                      <Button
                        variant="secondary"
                        className="flex-1"
                        disabled={actionsDisabled || runtime !== 'running'}
                        onClick={() => void runLifecycle('restart')}
                      >
                        重启
                      </Button>
                      {!configOpen ? (
                        <Button
                          variant="secondary"
                          className="shrink-0"
                          disabled={actionsDisabled}
                          onClick={() => {
                            setNotice('config', null)
                            setConfigOpen(true)
                          }}
                        >
                          重新配置
                        </Button>
                      ) : null}
                    </>
                  )}
                </div>
              </>
            ) : null}
            {notices.config ? <NoticeLine notice={notices.config} /> : null}
            {status?.startup_error ? (
              <div className="mt-3">
                <ErrorBox summary="守护进程没有启动成功。" detail={status.startup_error} />
              </div>
            ) : null}
          </Card>
        ) : null}

        {pageState === 'ready' && (removedState || configOpen)
          ? renderConfigCard(
              '重新配置',
              removedState
                ? '请到网页「电脑」里添加电脑，把新的配置码粘贴到这里。'
                : '粘贴从网页复制的配置码，保存后守护进程会重新连接服务器。要撤销这台电脑的接入，请在网页「电脑」里删除这台电脑。',
            )
          : null}

        {pageState === 'ready' && (hostSettings?.supported || hostSettingsError) ? (
          <Card title="系统设置">
            {hostSettingsError ? (
              <ErrorBox
                summary="读取系统设置失败。"
                detail={hostSettingsError}
                onRetry={() => void refreshHostSettings()}
              />
            ) : hostSettings ? (
              <>
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">保持系统唤醒</p>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      电脑息屏后仍保持联网，其他设备才能连上这台电脑。屏幕仍会按电源计划熄灭；用电池时会多耗电。
                    </p>
                  </div>
                  <Switch
                    checked={hostSettings.keepAwake}
                    disabled={actionsDisabled}
                    onCheckedChange={(checked) => void toggleKeepAwake(checked)}
                  />
                </div>
                <div className="my-3 border-t border-border" />
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">以管理员权限运行</p>
                    <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                      有些操作需要管理员权限，例如操作其他软件的窗口、安装依赖、管理计划任务。开启时
                      Windows 会请求授权，并重启守护进程。
                    </p>
                    {!hostSettings.canRunAsAdmin ? (
                      <p className="mt-1 text-xs text-destructive">
                        这个 Windows 账号不是管理员，无法开启。请让管理员把这个账号加入管理员组。
                      </p>
                    ) : null}
                  </div>
                  <Switch
                    checked={hostSettings.runAsAdmin}
                    disabled={actionsDisabled || !hostSettings.canRunAsAdmin}
                    onCheckedChange={(checked) => void toggleRunAsAdmin(checked)}
                  />
                </div>
                {adminMode && status?.elevated === false ? (
                  <div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                    <p className="text-sm text-destructive">
                      {runtime === 'running'
                        ? '管理员模式已开启，但守护进程还没有管理员权限。先点上面的「重启」；如果还是不行，把这个开关关掉再打开。'
                        : '管理员模式已开启，但守护进程还没有管理员权限。等它启动完成后点「重启」；如果还是不行，把这个开关关掉再打开。'}
                    </p>
                  </div>
                ) : null}
                {notices.system ? <NoticeLine notice={notices.system} /> : null}
              </>
            ) : (
              <p className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
                <Loader2 size={14} className="animate-spin" />
                读取中…
              </p>
            )}
          </Card>
        ) : null}

        {pageState === 'ready' ? (
          <Card title="版本更新">
            {updateError ? (
              <>
                <ErrorBox
                  summary="无法获取更新信息。"
                  detail={updateError}
                  onRetry={() => void refreshUpdate()}
                />
              </>
            ) : !update ? (
              <p className="flex items-center gap-2 py-1 text-sm text-muted-foreground">
                <Loader2 size={14} className="animate-spin" />
                读取中…
              </p>
            ) : !update.supported ? (
              <p className="text-sm text-muted-foreground">当前是开发构建，不能自动更新。</p>
            ) : !update.feedConfigured ? (
              <p className="text-sm text-muted-foreground">
                {update.feedErrorKind === 'invalid'
                  ? '更新源地址无效，无法检查更新。'
                  : '没有读到服务器地址，暂时无法检查更新。'}
              </p>
            ) : downloadedVersion ? (
              <>
                <Row label="待安装">{downloadedVersion}</Row>
                <Button
                  variant="primary"
                  className="mt-3 w-full"
                  disabled={actionsDisabled}
                  onClick={() => setUpdateOpen(true)}
                >
                  安装并重启
                </Button>
              </>
            ) : availableVersion ? (
              <>
                <Row label="新版本">{availableVersion}</Row>
                <Button
                  variant="primary"
                  className="mt-3 w-full"
                  disabled={actionsDisabled}
                  onClick={() => void downloadUpdate()}
                >
                  下载更新
                </Button>
              </>
            ) : (
              <Button
                variant="secondary"
                className="w-full"
                disabled={actionsDisabled}
                onClick={() => void checkUpdate()}
              >
                检查更新
              </Button>
            )}
            {busy?.section === 'update' ? (
              <p
                className="mt-2 flex items-center gap-2 text-sm text-muted-foreground"
                role="status"
              >
                <Loader2 size={14} className="animate-spin" />
                {busy.label}
              </p>
            ) : null}
            {notices.update ? <NoticeLine notice={notices.update} /> : null}
          </Card>
        ) : null}

        {pageState !== 'loading' ? (
          <Card title="日志">
            <p className="text-sm text-muted-foreground">
              出问题时，导出日志发给技术支持，里面包含守护进程最近的运行记录。
            </p>
            <Button
              variant="secondary"
              className="mt-3"
              disabled={actionsDisabled}
              onClick={() => void exportLogs()}
            >
              {busy?.section === 'logs' ? '正在导出…' : '导出日志'}
            </Button>
            {notices.logs ? <NoticeLine notice={notices.logs} /> : null}
          </Card>
        ) : null}

        {pageState !== 'loading' ? (
          <Card title="退出">
            <p className="text-sm text-muted-foreground">
              停止守护进程和正在运行的任务，并退出应用。下次登录不会自动启动服务，手动打开应用可恢复。
            </p>
            <Button
              variant="secondary"
              className="mt-3 border-destructive/40 text-destructive"
              disabled={actionsDisabled}
              onClick={() => setQuitOpen(true)}
            >
              停止服务并退出
            </Button>
          </Card>
        ) : null}
      </div>

      <Dialog open={quitOpen} onOpenChange={setQuitOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>停止服务并退出</DialogTitle>
            <DialogDescription className="mt-2">
              将停止守护进程和正在运行的任务，并退出应用。下次登录不会自动启动服务，手动打开应用可恢复。确定退出吗？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end sm:space-x-0">
            <Button
              variant="secondary"
              className="w-full sm:w-auto"
              autoFocus
              onClick={() => setQuitOpen(false)}
            >
              取消
            </Button>
            <Button variant="primary" className="w-full sm:w-auto" onClick={() => void quit()}>
              确定退出
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={updateOpen} onOpenChange={setUpdateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>安装更新</DialogTitle>
            <DialogDescription className="mt-2">
              安装会停止守护进程和正在运行的任务，更新完成后自动恢复。确定安装并重启吗？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end sm:space-x-0">
            <Button
              variant="secondary"
              className="w-full sm:w-auto"
              autoFocus
              onClick={() => setUpdateOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              className="w-full sm:w-auto"
              onClick={() => void installUpdate()}
            >
              安装并重启
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={dialog?.kind === 'progress'}>
        <DialogContent
          aria-describedby={undefined}
          onEscapeKeyDown={(event) => event.preventDefault()}
        >
          <div className="flex flex-col items-center py-6">
            <Loader2 size={28} className="animate-spin text-primary" />
            <DialogTitle className="mt-5 text-base font-medium">
              {dialog?.kind === 'progress' ? dialog.title : ''}
            </DialogTitle>
            <p className="mt-2 text-xs text-muted-foreground">通常需要几秒钟，请不要关闭窗口。</p>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={dialog?.kind === 'failure'}
        onOpenChange={(open) => {
          if (!open) setDialog(null)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{dialog?.kind === 'failure' ? dialog.title : ''}</DialogTitle>
            <DialogDescription className="mt-2">可以把下面的错误复制给技术支持。</DialogDescription>
          </DialogHeader>
          {dialog?.kind === 'failure' ? (
            <div className="mt-4">
              <ErrorBox summary={dialog.summary} detail={dialog.detail} />
            </div>
          ) : null}
          <DialogFooter className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end sm:space-x-0">
            <Button
              variant="primary"
              className="w-full sm:w-auto"
              autoFocus
              onClick={() => setDialog(null)}
            >
              关闭
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
