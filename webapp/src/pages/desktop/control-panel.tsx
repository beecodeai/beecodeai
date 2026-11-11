import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import {
  Button,
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
  Switch,
} from '@/components/ui'
import { DialogDescription } from '@/components/ui/dialog'
import { useClipboard } from '@/hooks/use-clipboard'
import { buildId } from '@/lib/build-id'
import { errorText, isSdkError } from '@/lib/sdk'
import { saveLocalText } from '@/plugins/file-download'
import {
  type ControlPlaneStatus,
  controlPlane,
  type DesktopSettings,
  type LocalServerStatus,
  listenLocalServerLog,
  type SharingStatus,
} from '@/services/control-plane'
import { prepareDaemonInstallConfig } from '@/services/daemon-install'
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
type Notice = { kind: 'ok' | 'warn' | 'error'; text: string }
type Busy = { section: SectionKey; label: string }

type ActionDialog =
  | { kind: 'progress'; title: string }
  | { kind: 'failure'; title: string; summary: string; detail: string }

type DaemonState = 'running' | 'disconnected' | 'stopped'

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
  // 进程还在但健康检查没通：未连接（自动重试），不是「已停止」。
  if (output.taskState === 'Running') return 'disconnected'
  return 'stopped'
}

function connectionText(
  runtime: DaemonState,
  registerState: string | null | undefined,
  removed: boolean,
): string {
  if (runtime === 'stopped') return removed ? '已被移除（服务已停止）' : '已停止'
  if (removed) return registerState === 'deleting' ? '正在断开…' : '已被移除'
  if (runtime === 'running') {
    switch (registerState) {
      case 'registering':
        return '正在连接…'
      case 'deleting':
        return '正在断开…'
      case 'deleted':
        return '已被移除'
      default:
        return '运行中'
    }
  }
  switch (registerState) {
    case 'registered':
      return '未连接'
    case 'registering':
      return '未连接，正在连接…'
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

function NoticeLine({ notice }: { notice: Notice }) {
  return (
    <p
      className={
        'mt-2 text-sm ' +
        (notice.kind === 'ok'
          ? 'text-green-600'
          : notice.kind === 'warn'
            ? 'text-amber-600'
            : 'text-destructive')
      }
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
  const [status, setStatus] = useState<ControlPlaneStatus | null>(null)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [desktopSettings, setDesktopSettings] = useState<DesktopSettings | null>(null)
  const [config, setConfig] = useState('')
  const [preparedConfig, setPreparedConfig] = useState('')
  const [configMeta, setConfigMeta] = useState<{
    name: string
    computerId: number
    serverUrl: string
    expiresAt: number
  } | null>(null)
  const [exitOpen, setExitOpen] = useState(false)
  const [notices, setNotices] = useState<Partial<Record<SectionKey, Notice>>>({})
  const [busy, setBusy] = useState<Busy | null>(null)
  const [dialog, setDialog] = useState<ActionDialog | null>(null)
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
  // 忙碌文案本身就是状态：开启只建转发规则（不等服务端），关掉时只需一句「正在关闭」。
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

  const refreshDesktopSettings = useCallback(async () => {
    try {
      setDesktopSettings(await controlPlane.desktopSettings())
    } catch (error) {
      void errorText(error)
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
    await Promise.all([refreshStatus(), refreshDesktopSettings()])
  }, [refreshStatus, refreshDesktopSettings])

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
      const next = await controlPlane.localServerStart()
      setLocalServer(next)
      if (!getServerUrl() && next.publicUrl) {
        appRuntime?.handleSetupComplete(next.publicUrl, next.bootstrapCode ?? undefined)
        navigate('/')
      }
    } catch (error) {
      setStartError(errorText(error))
    } finally {
      startingRef.current = false
      setStarting(false)
      await refreshLocalServer()
    }
  }, [appRuntime, navigate, refreshLocalServer])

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

  const toggleSharing = useCallback(
    async (next: boolean) => {
      if (sharingBusyRef.current) return
      sharingBusyRef.current = true
      // 开启只建转发规则；提权要等系统确认框——正常时系统约 2 分钟自己取消，
      // 确认框进程异常时由提权调用自己的上限兜底，所以文案里不写具体秒数。
      setSharingBusy(next ? '正在配置共享…' : '正在关闭共享…')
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

  const stopLocalServer = useCallback(async () => {
    try {
      setLocalServer(await controlPlane.localServerStop())
    } catch (error) {
      setStartError(errorText(error))
    } finally {
      await refreshLocalServer()
    }
  }, [refreshLocalServer])

  const installLocalServer = useCallback(async () => {
    if (installingRef.current) return
    installingRef.current = true
    setInstalling(true)
    setServerLog([])
    setInstallError(null)
    try {
      const next = await controlPlane.localServerInstall()
      setLocalServer(next)
      if (!getServerUrl() && next.running && next.publicUrl) {
        appRuntime?.handleSetupComplete(next.publicUrl, next.bootstrapCode ?? undefined)
        navigate('/')
      }
    } catch (error) {
      setInstallError(errorText(error))
    } finally {
      installingRef.current = false
      setInstalling(false)
      await refreshLocalServer()
    }
  }, [appRuntime, navigate, refreshLocalServer])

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

  const prepareConfig = useCallback(async () => {
    const value = config.trim()
    if (!value) return
    const current = getServerUrl() ?? localServer?.publicUrl
    setBusy({ section: 'config', label: '正在验证配置码…' })
    setNotice('config', null)
    try {
      if (current) {
        const prepared = await prepareDaemonInstallConfig(value, current)
        setPreparedConfig(prepared.code)
        setConfigMeta(prepared)
      } else {
        setPreparedConfig(value)
        setConfigMeta(null)
      }
    } catch (error) {
      // 旧服务端没有 prepareInstallConfig：退回旧行为，原始码直接交给 daemon，由 enroll 校验。
      // App 走自动更新、服务端不跟着升级时就会走到这里，不能把它当成配置码无效。
      if (isSdkError(error) && error.code === 'MethodNotFound') {
        setPreparedConfig(value)
        setConfigMeta(null)
        setNotice('config', {
          kind: 'warn',
          text: '当前服务器版本较旧，未做预校验；保存后由守护进程直接校验。',
        })
        return
      }
      setNotice('config', { kind: 'error', text: '配置码验证失败：' + errorText(error) })
    } finally {
      setBusy(null)
    }
  }, [config, localServer, setNotice])

  const saveConfig = useCallback(async () => {
    const code = preparedConfig || config.trim()
    if (!code) return
    const ok = await runLongAction({
      progress: '正在保存配置…',
      failureTitle: '保存配置失败',
      failureSummary: '配置码没有保存成功。',
      action: () => controlPlane.saveConfig(code),
    })
    if (ok) {
      setConfig('')
      setPreparedConfig('')
      setConfigMeta(null)
      clearRemovedInSession()
      setRemoved(false)
      setConfigOpen(false)
      setNotice('config', { kind: 'ok', text: '配置已保存，守护进程已重启。' })
      await refreshAll()
    }
  }, [config, preparedConfig, runLongAction, setNotice, refreshAll])

  const exitServer = useCallback(async () => {
    setExitOpen(false)
    try {
      await appRuntime?.leaveServer()
      navigate('/')
    } catch (error) {
      setNotice('system', { kind: 'error', text: '退出服务器失败：' + errorText(error) })
    }
  }, [appRuntime, navigate, setNotice])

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
        await refreshDesktopSettings()
      } catch (error) {
        setNotice('system', { kind: 'error', text: '保存失败：' + errorText(error) })
        await refreshDesktopSettings()
      } finally {
        setBusy(null)
      }
    },
    [setNotice, refreshDesktopSettings],
  )

  const toggleRunAsAdmin = useCallback(
    async (enabled: boolean) => {
      if (busyRef.current || dialogRef.current) return
      setBusy({ section: 'system', label: '' })
      setNotice('system', null)
      try {
        await controlPlane.setRunAsAdmin(enabled)
        await refreshDesktopSettings()
        await refreshStatus()
      } catch (error) {
        setNotice('system', { kind: 'error', text: '保存失败：' + errorText(error) })
        await refreshDesktopSettings()
      } finally {
        setBusy(null)
      }
    },
    [setNotice, refreshDesktopSettings, refreshStatus],
  )

  const output = parseOutput(status?.output ?? '')
  const configured = status?.configured === true
  const runtime = daemonState(output)
  const registerState = status?.register_state
  const removedState = removed || registerState === 'deleting' || registerState === 'deleted'
  const connection = connectionText(runtime, registerState, removedState)
  const actionsDisabled = busy !== null || dialog !== null
  // 状态标签只有「未安装」；是否就绪只影响 guidance 和主按钮（一键安装 / 重新检测）。
  const localState = localServer
    ? localServer.wsl?.stopped
      ? '未运行'
      : installing
        ? '安装中'
        : localServer.installed
          ? localServer.running
            ? '运行中'
            : '未运行'
          : '未安装'
    : '读取中'
  const localTone =
    localState === '运行中'
      ? 'bg-success'
      : localState === '未运行'
        ? 'bg-muted-foreground/40'
        : localState === '未安装'
          ? localServer?.ready
            ? 'bg-amber-500'
            : 'bg-muted-foreground/40'
          : 'bg-amber-500'
  const daemonTone =
    runtime === 'running'
      ? 'bg-success'
      : runtime === 'disconnected'
        ? 'bg-amber-500'
        : 'bg-muted-foreground/40'

  const serverAction =
    installing || starting ? (
      <Loader2 className="size-4 animate-spin text-muted-foreground" />
    ) : localServer?.wsl?.stopped ? (
      <Button
        variant="primary"
        size="sm"
        disabled={actionsDisabled}
        onClick={() => void startLocalServer()}
      >
        启动服务器
      </Button>
    ) : localServer?.installed ? (
      localServer.running ? (
        <Button
          variant="primary"
          size="sm"
          disabled={actionsDisabled}
          onClick={() => void stopLocalServer()}
        >
          停止服务器
        </Button>
      ) : (
        <Button
          variant="primary"
          size="sm"
          disabled={actionsDisabled}
          onClick={() => void startLocalServer()}
        >
          启动服务器
        </Button>
      )
    ) : localServer?.ready ? (
      <Button
        variant="primary"
        size="sm"
        disabled={actionsDisabled}
        onClick={() => void installLocalServer()}
      >
        一键安装
      </Button>
    ) : (
      <Button
        variant="secondary"
        size="sm"
        disabled={actionsDisabled}
        onClick={() => void refreshLocalServer()}
      >
        检测
      </Button>
    )

  // 运行中和未连接（进程还在、自动重试）都能停；只有已停止才需要启动。
  const daemonAction = !configured ? null : runtime === 'stopped' ? (
    <Button
      variant="primary"
      size="sm"
      disabled={actionsDisabled}
      onClick={() => void runLifecycle('start')}
    >
      启动
    </Button>
  ) : (
    <Button
      variant="primary"
      size="sm"
      disabled={actionsDisabled}
      onClick={() => void runLifecycle('stop')}
    >
      停止
    </Button>
  )

  // 退出要求服务器和守护进程都已停止：还在跑就先提示，不在退出里顺手停掉（与手机本机页一致）。
  const daemonRunning = configured && runtime !== 'stopped'
  const exitBlocked = Boolean(localServer?.running) || daemonRunning

  const showConfig = !configured || configOpen || removedState
  const configDescription = removedState
    ? '这台电脑已被移除。请到网页「电脑」里重新添加，把新的配置码粘贴到这里。'
    : configured
      ? '粘贴新的配置码；确认后会先停当前守护进程，再换码启动。'
      : '打开「我的 → 电脑」里的这台电脑，在「在电脑上安装」或「重新安装」区域复制配置码。'

  return (
    <div className="flex h-full flex-col bg-muted">
      <PageHeader title="本机" className="[&_h1]:text-[24px]" />
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-2xl space-y-8 px-5 py-6">
          <section>
            <h2 className="mb-3 text-xl font-semibold text-foreground">服务器</h2>
            <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
              <div className="flex items-center gap-3 px-4 py-4 sm:px-5">
                <p className="shrink-0 text-[17px] leading-6 text-foreground">运行状态</p>
                <span className={'size-1.5 shrink-0 rounded-full ' + localTone} />
                <span className="text-[13px] text-muted-foreground">{localState}</span>
                <div className="ml-auto flex shrink-0 items-center">{serverAction}</div>
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
                <p className="text-[17px] leading-6 text-foreground">地址</p>
                <div className="flex min-w-0 items-center gap-1.5">
                  <span className="text-scroll max-w-[260px] font-mono text-xs text-foreground">
                    {localServer?.publicUrl ?? '—'}
                  </span>
                  {localServer?.publicUrl ? (
                    <button
                      type="button"
                      className="shrink-0 text-primary"
                      onClick={() => void copy(localServer.publicUrl ?? '')}
                    >
                      {copied ? '已复制' : '复制'}
                    </button>
                  ) : null}
                </div>
              </div>
              <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
                <p className="text-[17px] leading-6 text-foreground">版本</p>
                <span className="text-scroll max-w-[260px] font-mono text-xs text-foreground">
                  {localServer?.serverBuildId ?? '—'}
                </span>
              </div>
              {localServer?.installed &&
              localServer.bootstrapCode &&
              localServer.initialized === false ? (
                <div className="flex items-start justify-between gap-3 px-4 py-3.5 sm:px-5">
                  <div>
                    <p className="text-[17px] leading-6 text-foreground">登录码</p>
                    <p className="mt-0.5 text-[15px] leading-6 text-muted-foreground">
                      第一次打开管理界面时填这个登录码，设置管理员后失效。
                    </p>
                  </div>
                  <button
                    type="button"
                    className="font-mono text-sm tracking-wider text-foreground"
                    onClick={() => void copy(localServer.bootstrapCode ?? '')}
                  >
                    {localServer.bootstrapCode}
                  </button>
                </div>
              ) : null}
              {sharing?.visible ? (
                <>
                  <div className="flex items-start justify-between gap-4 px-4 py-3.5 sm:px-5">
                    <div className="min-w-0">
                      <p className="text-[17px] leading-6 text-foreground">允许其他设备访问</p>
                      <p className="mt-0.5 text-[15px] leading-6 text-muted-foreground">
                        开启后，其他设备可以用下面的访问地址打开这个服务端。
                      </p>
                    </div>
                    <Switch
                      checked={sharing.enabled}
                      disabled={actionsDisabled || sharingBusy !== null}
                      onCheckedChange={(next) => void toggleSharing(next)}
                    />
                  </div>
                  {sharing.enabled && sharing.state === 'ready' && sharing.lanUrl ? (
                    <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
                      <p className="text-[17px] leading-6 text-foreground">访问地址</p>
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span className="text-scroll max-w-[260px] font-mono text-xs text-foreground">
                          {sharing.lanUrl}
                        </span>
                        <button
                          type="button"
                          className="shrink-0 text-primary"
                          onClick={() => void copy(sharing.lanUrl ?? '')}
                        >
                          {copied ? '已复制' : '复制'}
                        </button>
                      </span>
                    </div>
                  ) : null}
                  {sharingBusy ? (
                    <p className="px-4 pb-3 text-sm text-muted-foreground sm:px-5">{sharingBusy}</p>
                  ) : null}
                  {sharingError ? (
                    <p className="px-4 pb-3 text-sm text-destructive sm:px-5">{sharingError}</p>
                  ) : null}
                </>
              ) : null}
              {!localServer?.installed && !localServer?.ready && localServer?.guidance ? (
                <p className="px-4 pb-4 text-sm text-muted-foreground sm:px-5">
                  {localServer.guidance}
                </p>
              ) : null}
              {localServerError ? (
                <p className="px-4 pb-4 text-sm text-destructive sm:px-5">
                  读取本机服务端状态失败：{localServerError}
                </p>
              ) : null}
              {localServer?.error ? (
                <p className="px-4 pb-4 text-sm text-destructive sm:px-5">{localServer.error}</p>
              ) : null}
              {installError ? (
                <p className="px-4 pb-4 text-sm text-destructive sm:px-5">
                  安装没有完成：{installError}
                </p>
              ) : null}
              {startError ? (
                <p className="px-4 pb-4 text-sm text-destructive sm:px-5">
                  启动没有完成：{startError}
                </p>
              ) : null}
              {installing ? (
                <div className="px-4 pb-4 sm:px-5">
                  <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="size-4 animate-spin" /> 正在安装，请不要关闭窗口。
                  </p>
                </div>
              ) : null}
            </div>
          </section>

          <section>
            <h2 className="mb-3 text-xl font-semibold text-foreground">守护进程</h2>
            <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
              <div className="flex items-center gap-3 px-4 py-4 sm:px-5">
                <p className="shrink-0 text-[17px] leading-6 text-foreground">运行状态</p>
                <span className={'size-1.5 shrink-0 rounded-full ' + daemonTone} />
                <span className="text-[13px] text-muted-foreground">
                  {status ? (configured ? connection : '未配置') : '读取中'}
                </span>
                <div className="ml-auto flex shrink-0 items-center">
                  {daemonAction}
                  {configured ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      className="ml-2"
                      disabled={actionsDisabled}
                      onClick={() => setConfigOpen((open) => !open)}
                    >
                      配置
                    </Button>
                  ) : null}
                </div>
              </div>
              {configured ? (
                <>
                  <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
                    <p className="text-[17px] leading-6 text-foreground">接入配置</p>
                    <p className="text-[15px] leading-6 text-muted-foreground">
                      电脑编号 {status?.computer_id ?? '—'}
                    </p>
                  </div>
                  <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
                    <p className="text-[17px] leading-6 text-foreground">版本</p>
                    <span className="text-scroll max-w-[260px] font-mono text-xs text-foreground">
                      {status?.daemon_build_id ?? '—'}
                    </span>
                  </div>
                  {desktopSettings?.supported ? (
                    <>
                      <div className="flex items-start justify-between gap-4 px-4 py-3.5 sm:px-5">
                        <div>
                          <p className="text-[17px] leading-6 text-foreground">保持系统唤醒</p>
                          <p className="mt-0.5 text-[15px] leading-6 text-muted-foreground">
                            息屏后保持联网；关闭后，远程连接和正在运行的任务可能中断。
                          </p>
                        </div>
                        <Switch
                          checked={desktopSettings.keepAwake}
                          disabled={actionsDisabled}
                          onCheckedChange={(checked) => void toggleKeepAwake(checked)}
                        />
                      </div>
                      <div className="flex items-start justify-between gap-4 px-4 py-3.5 sm:px-5">
                        <div>
                          <p className="text-[17px] leading-6 text-foreground">以管理员权限运行</p>
                          <p className="mt-0.5 text-[15px] leading-6 text-muted-foreground">
                            需要管理员权限的操作；开启时 Windows 会请求授权，并重启守护进程。
                          </p>
                        </div>
                        <Switch
                          checked={desktopSettings.runAsAdmin}
                          disabled={actionsDisabled || !desktopSettings.canRunAsAdmin}
                          onCheckedChange={(checked) => void toggleRunAsAdmin(checked)}
                        />
                      </div>
                      {desktopSettings.canRunAsAdmin ? null : (
                        <p className="px-4 pb-3 text-[13px] leading-5 text-muted-foreground sm:px-5">
                          需要管理员账号才能让守护进程以管理员权限运行。
                        </p>
                      )}
                    </>
                  ) : null}
                </>
              ) : null}
              {showConfig ? (
                <div className="px-4 py-4 sm:px-5">
                  <p className="text-[15px] leading-6 text-muted-foreground">{configDescription}</p>
                  <div className="mt-3 flex items-center gap-2">
                    <Input
                      value={config}
                      onChange={(event) => {
                        setConfig(event.target.value)
                        setPreparedConfig('')
                        setConfigMeta(null)
                        setNotice('config', null)
                      }}
                      placeholder="粘贴配置码"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={actionsDisabled}
                      className="min-w-0 flex-1"
                    />
                    <Button
                      variant="primary"
                      size="lg"
                      disabled={actionsDisabled || !config.trim()}
                      onClick={() => void prepareConfig()}
                    >
                      配置
                    </Button>
                  </div>
                  {configMeta ? (
                    <div className="mt-3 rounded-lg bg-muted/60 p-3 text-[13px] leading-5 text-muted-foreground">
                      <p>
                        配置码属于「{configMeta.name}」（编号 {configMeta.computerId}）。
                      </p>
                      <p className="mt-0.5">守护进程将连接：{configMeta.serverUrl}</p>
                      <p className="mt-0.5">
                        有效期至 {new Date(configMeta.expiresAt).toLocaleString()}
                      </p>
                      <Button
                        variant="primary"
                        className="mt-3 w-full"
                        disabled={actionsDisabled}
                        onClick={() => void saveConfig()}
                      >
                        确认配置
                      </Button>
                    </div>
                  ) : null}
                  {preparedConfig && !configMeta ? (
                    <Button
                      variant="primary"
                      className="mt-3 w-full"
                      disabled={actionsDisabled}
                      onClick={() => void saveConfig()}
                    >
                      确认配置
                    </Button>
                  ) : null}
                  {notices.config ? <NoticeLine notice={notices.config} /> : null}
                </div>
              ) : null}
              {statusError ? (
                <p className="px-4 pb-4 text-sm text-destructive sm:px-5">
                  读取本机状态失败：{statusError}
                </p>
              ) : null}
              {status?.startup_error ? (
                <p className="px-4 pb-4 text-sm text-destructive sm:px-5">{status.startup_error}</p>
              ) : null}
            </div>
          </section>

          <section>
            <h2 className="mb-3 text-xl font-semibold text-foreground">其他</h2>
            <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
              <button
                type="button"
                className="flex w-full items-center justify-between gap-4 px-4 py-4 text-left hover:bg-muted/50 sm:px-5"
                disabled={actionsDisabled}
                onClick={() => void exportLogs()}
              >
                <span>
                  <span className="block text-[17px] leading-6 text-foreground">运行日志</span>
                  <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
                    包含服务器和守护进程最近的运行记录。
                  </span>
                </span>
                <span className="text-muted-foreground">›</span>
              </button>
              <button
                type="button"
                className="flex w-full items-center justify-between gap-4 px-4 py-4 text-left text-destructive hover:bg-muted/50 sm:px-5"
                disabled={actionsDisabled}
                onClick={() => setExitOpen(true)}
              >
                <span>
                  <span className="block text-[17px] leading-6">退出服务器</span>
                  <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
                    退出登录并清除服务器地址和守护进程配置；服务器上的数据不会删除。
                  </span>
                </span>
                <span className="text-muted-foreground">›</span>
              </button>
            </div>
            {notices.logs ? (
              <div className="px-1">
                <NoticeLine notice={notices.logs} />
              </div>
            ) : null}
          </section>
        </div>
      </div>

      {/* 退出确认在桌面也是贴底弹层（与手机同一个组件），只是按内容贴合、隐藏拖拽把手。 */}
      <Drawer open={exitOpen} onOpenChange={setExitOpen}>
        <DrawerContent
          fitContent
          hideHandle
          className="mx-auto w-full max-w-[28rem]"
          overlayClassName="bg-black/40"
        >
          <DrawerHeader>
            <DrawerTitle>{exitBlocked ? '先停止再退出' : '退出服务器？'}</DrawerTitle>
            <DrawerDescription className="mt-1.5">
              {exitBlocked
                ? localServer?.running && daemonRunning
                  ? '本机服务器和守护进程还在运行。先停止它们，再退出服务器。'
                  : localServer?.running
                    ? '本机服务器还在运行。先停止它，再退出服务器。'
                    : '守护进程还在运行。先停止它，再退出服务器。'
                : '退出后，这台设备会退出登录，并清除服务器地址和守护进程配置。服务器上的任务和数据不会删除。'}
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter className="pt-4">
            {exitBlocked ? (
              <Button
                variant="secondary"
                className="h-11 w-full"
                onClick={() => setExitOpen(false)}
              >
                知道了
              </Button>
            ) : (
              <>
                <Button
                  variant="outline"
                  className="h-11 w-full border-destructive/50 text-destructive hover:bg-destructive/5"
                  onClick={() => void exitServer()}
                >
                  退出服务器
                </Button>
                <Button
                  variant="secondary"
                  className="h-11 w-full"
                  onClick={() => setExitOpen(false)}
                >
                  取消
                </Button>
              </>
            )}
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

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
