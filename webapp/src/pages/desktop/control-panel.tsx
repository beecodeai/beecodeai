import { Loader2 } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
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
import { buildId } from '@/lib/build-id'
import { errorText } from '@/lib/sdk'
import {
  type ControlPlaneStatus,
  controlPlane,
  type HostSettings,
  type UpdateStatus,
} from '@/services/control-plane'

interface DaemonOutput {
  health?: boolean
  taskState?: string
  buildId?: string
}

function parseOutput(output: string): DaemonOutput {
  if (!output) return {}
  try {
    return JSON.parse(output) as DaemonOutput
  } catch {
    return {}
  }
}

function daemonState(status: ControlPlaneStatus, output: DaemonOutput): string {
  if (!status.configured) return '需要配置'
  if (output.health === true) return '运行中'
  if (output.taskState === 'Running') return '启动中'
  return '已停止'
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="min-w-0 truncate text-right">{children}</span>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="rounded-xl border border-border bg-background p-4">
      <h2 className="mb-2 text-sm font-semibold">{title}</h2>
      {children}
    </section>
  )
}

/** 控制面「本机」：与业务 Server/登录互不耦合。 */
export function ControlPanel() {
  const [status, setStatus] = useState<ControlPlaneStatus | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [config, setConfig] = useState('')
  const [busy, setBusy] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionLabel, setActionLabel] = useState<string | null>(null)
  const [quitOpen, setQuitOpen] = useState(false)
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [availableVersion, setAvailableVersion] = useState<string | null>(null)
  const [downloadedVersion, setDownloadedVersion] = useState<string | null>(null)
  const [updateOpen, setUpdateOpen] = useState(false)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [hostSettings, setHostSettings] = useState<HostSettings | null>(null)
  const [hostSettingsError, setHostSettingsError] = useState<string | null>(null)
  const busyRef = useRef(false)
  busyRef.current = busy !== null
  const errorRef = useRef<HTMLDivElement | null>(null)

  const refresh = useCallback(async () => {
    try {
      setStatus(await controlPlane.status())
      setLoadError(null)
    } catch (error) {
      setLoadError(errorText(error))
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

  // 状态区与「桌面更新」共用同一刷新节奏：Server 配置变化后，更新卡片不能停留在旧快照。
  const refreshAll = useCallback(async () => {
    await Promise.all([refresh(), refreshUpdate()])
  }, [refresh, refreshUpdate])

  const refreshHostSettings = useCallback(async () => {
    try {
      setHostSettings(await controlPlane.hostSettings())
      setHostSettingsError(null)
    } catch (error) {
      setHostSettingsError(errorText(error))
    }
  }, [])

  useEffect(() => {
    void refreshHostSettings()
  }, [refreshHostSettings])

  useEffect(() => {
    void refreshAll()
    const timer = window.setInterval(() => {
      if (!busyRef.current && !document.hidden) void refreshAll()
    }, 4000)
    return () => window.clearInterval(timer)
  }, [refreshAll])

  const run = async (
    label: string,
    action: () => Promise<unknown>,
    success: string | ((result: unknown) => string),
  ) => {
    if (busyRef.current) return
    setBusy(label)
    setActionLabel(label)
    setFeedback(null)
    setActionError(null)
    try {
      const result = await action()
      setFeedback(typeof success === 'function' ? success(result) : success)
      await refreshAll()
      await refreshHostSettings()
    } catch (error) {
      setActionError(errorText(error))
      void refreshHostSettings()
    } finally {
      setBusy(null)
    }
  }

  const checkUpdate = () =>
    run(
      '正在检查更新…',
      async () => {
        const result = await controlPlane.checkUpdate()
        setAvailableVersion(result.availableVersion)
        return result.availableVersion
      },
      (result) => (result ? `发现新版本 ${String(result)}` : '已是最新版本'),
    )

  const downloadUpdate = () =>
    run(
      '正在下载更新…',
      async () => {
        const result = await controlPlane.downloadUpdate()
        setAvailableVersion(null)
        setDownloadedVersion(result.version)
        return result.version
      },
      (result) => `已下载 ${String(result)}，待安装`,
    )

  const output = parseOutput(status?.output ?? '')
  const configured = status?.configured === true
  const healthy = output.health === true
  const actionName = actionLabel ? actionLabel.replace('正在', '').replace('…', '') : ''
  const elevated = status?.elevated
  const adminMode = hostSettings?.runAsAdmin === true
  const permission =
    elevated === true ? '管理员' : elevated === false ? (adminMode ? '受限' : '标准') : '—'
  const displayError =
    status?.startup_error ??
    (actionError
      ? actionName
        ? actionName + '失败：' + actionError
        : actionError
      : (hostSettingsError ?? loadError))

  useEffect(() => {
    if (displayError && errorRef.current) errorRef.current.scrollIntoView?.({ block: 'center' })
  }, [displayError])

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 p-5">
        <header>
          <h1 className="text-lg font-semibold">本机</h1>
          <p className="mt-1 text-sm text-muted-foreground">
            Daemon 控制与本机状态；与业务 Server、登录互不耦合。
          </p>
        </header>

        <Section title="状态">
          <Row label="Daemon">
            <span className="font-medium">{status ? daemonState(status, output) : '读取中…'}</span>
          </Row>
          <Row label="Server 连接">
            <span className="font-medium">
              {!status?.configured
                ? '未配置'
                : status.register_state === 'registered'
                  ? '已连接'
                  : '未连接（自动重试）'}
            </span>
          </Row>
          <Row label="Server URL">{status?.server_url ?? '—'}</Row>
          <Row label="Computer ID">{status?.computer_id ? String(status.computer_id) : '—'}</Row>
          <Row label="版本">
            daemon {output.buildId ?? '—'} / 桌面 {buildId ?? '开发构建'}
          </Row>
          {hostSettings?.supported ? (
            <Row label="运行权限">
              <span
                className={elevated === false && adminMode ? 'text-destructive' : 'font-medium'}
              >
                {permission}
              </span>
            </Row>
          ) : null}
        </Section>

        {hostSettings?.supported && configured ? (
          <Section title="系统">
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium">保持系统唤醒</p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  系统空闲或息屏时保持网络连接，Daemon
                  不会掉线；屏幕仍会按电源计划熄灭。电池供电时会增加耗电。
                </p>
              </div>
              <Switch
                checked={hostSettings.keepAwake}
                disabled={busy !== null}
                onCheckedChange={(checked) => {
                  void run(
                    '正在保存系统设置…',
                    () => controlPlane.setKeepAwake(checked),
                    checked ? '已开启保持系统唤醒。' : '已关闭保持系统唤醒。',
                  )
                }}
              />
            </div>
            <div className="my-3 border-t border-border" />
            <div className="flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium">以管理员权限运行</p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                  用于需要管理员权限的 Agent 操作（UIA、装依赖、管理计划任务）。切换会请求 Windows
                  授权并重启后台服务；默认关闭。
                </p>
                {!hostSettings.canRunAsAdmin ? (
                  <p className="mt-1 text-xs text-destructive">
                    当前 Windows 用户不是管理员组成员；需先由运维加入
                    Administrators，才能启用管理员模式。
                  </p>
                ) : null}
              </div>
              <Switch
                checked={hostSettings.runAsAdmin}
                disabled={busy !== null || !hostSettings.canRunAsAdmin}
                onCheckedChange={(checked) => {
                  void run(
                    '正在切换运行权限…',
                    () => controlPlane.setRunAsAdmin(checked),
                    checked ? '已开启管理员模式。' : '已关闭管理员模式。',
                  )
                }}
              />
            </div>
            {adminMode && elevated === false ? (
              <div className="mt-3 rounded-lg border border-destructive/40 bg-destructive/5 p-3">
                {!hostSettings.canRunAsAdmin ? (
                  <p className="text-sm text-destructive">
                    后台服务要求管理员权限，但当前 Windows 用户不在 Administrators
                    组；请运维把该用户加入 Administrators，或把计划任务改回标准权限。
                  </p>
                ) : (
                  <>
                    <p className="text-sm text-destructive">
                      管理员模式已开启，但后台服务当前不是管理员权限。请点「重启」应用权限；若任务定义本身不是管理员，点「修复管理员权限」。
                    </p>
                    <div className="mt-2 flex gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy !== null}
                        onClick={() => {
                          void run(
                            '正在重启…',
                            () => controlPlane.restartDaemon(),
                            'Daemon 已重启。',
                          )
                        }}
                      >
                        重启
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={busy !== null}
                        onClick={() => {
                          void run(
                            '正在修复管理员权限…',
                            () => controlPlane.repairDaemon(),
                            '已修复管理员权限。',
                          )
                        }}
                      >
                        修复管理员权限
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ) : null}
          </Section>
        ) : null}

        <Section title="安装配置">
          <Input
            value={config}
            onChange={(event) => setConfig(event.target.value)}
            placeholder="粘贴 beecodeai_ 开头的安装配置"
            autoComplete="off"
            spellCheck={false}
          />
          <Button
            variant="primary"
            className="mt-3 w-full"
            disabled={busy !== null || config.trim().length === 0}
            onClick={() => {
              void run(
                '正在保存并重启…',
                async () => {
                  await controlPlane.saveConfig(config.trim())
                  setConfig('')
                },
                '配置已保存，Daemon 已重启。',
              )
            }}
          >
            {busy === '正在保存并重启…' ? '保存并重启…' : '保存并重启'}
          </Button>
        </Section>

        <Section title="桌面更新">
          {updateError ? (
            <>
              <p className="text-sm text-destructive">读取更新状态失败：{updateError}</p>
              <Button
                variant="secondary"
                className="mt-3 w-full"
                onClick={() => void refreshUpdate()}
              >
                重试
              </Button>
            </>
          ) : !update ? (
            <p className="text-sm text-muted-foreground">读取中…</p>
          ) : !update.supported ? (
            <p className="text-sm text-muted-foreground">{update.reason ?? '本机不支持检查更新'}</p>
          ) : !update.feedConfigured ? (
            <p className="text-sm text-muted-foreground">
              {update.feedReason ?? '未配置更新源（Server 或 BEECODEAI_DESKTOP_UPDATE_URL）'}
            </p>
          ) : (
            <>
              <Row label="当前版本">{update.currentVersion || '—'}</Row>
              <Row label="Build ID">{buildId ?? '—'}</Row>
              {downloadedVersion ? (
                <>
                  <Row label="待安装">{downloadedVersion}</Row>
                  <Button
                    variant="primary"
                    className="mt-3 w-full"
                    disabled={busy !== null}
                    onClick={() => setUpdateOpen(true)}
                  >
                    安装并重启
                  </Button>
                </>
              ) : availableVersion ? (
                <>
                  <Row label="可更新">{availableVersion}</Row>
                  <Button
                    variant="primary"
                    className="mt-3 w-full"
                    disabled={busy !== null}
                    onClick={() => void downloadUpdate()}
                  >
                    下载更新
                  </Button>
                </>
              ) : (
                <Button
                  variant="secondary"
                  className="mt-3 w-full"
                  disabled={busy !== null}
                  onClick={() => void checkUpdate()}
                >
                  检查更新
                </Button>
              )}
            </>
          )}
        </Section>

        <Section title="生命周期">
          <div className="flex gap-2">
            <Button
              variant="secondary"
              className="flex-1"
              disabled={busy !== null || !configured || healthy}
              onClick={() => {
                void run('正在启动…', () => controlPlane.startDaemon(), 'Daemon 已启动。')
              }}
            >
              启动
            </Button>
            <Button
              variant="secondary"
              className="flex-1"
              disabled={busy !== null || !configured || !healthy}
              onClick={() => {
                void run('正在停止…', () => controlPlane.stopDaemon(), 'Daemon 已停止。')
              }}
            >
              停止
            </Button>
            <Button
              variant="secondary"
              className="flex-1"
              disabled={busy !== null || !configured}
              onClick={() => {
                void run('正在重启…', () => controlPlane.restartDaemon(), 'Daemon 已重启。')
              }}
            >
              重启
            </Button>
          </div>
        </Section>

        <Section title="危险区">
          <p className="text-sm text-muted-foreground">
            彻底退出会停止 Daemon、Agent 和 Runtime，并取消登录自启。
          </p>
          <Button
            variant="secondary"
            className="mt-3 border-destructive/40 text-destructive"
            disabled={busy !== null}
            onClick={() => setQuitOpen(true)}
          >
            彻底退出
          </Button>
        </Section>

        {feedback ? (
          <p className="text-sm text-green-600" role="status">
            {feedback}
          </p>
        ) : null}
        {displayError ? (
          <div
            ref={errorRef}
            className="rounded-xl border border-destructive/40 bg-destructive/5 p-3"
          >
            <p className="text-sm text-destructive">{displayError}</p>
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-muted-foreground">查看详情</summary>
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all text-xs text-muted-foreground">
                {status?.output || actionError || ''}
              </pre>
            </details>
          </div>
        ) : null}
        {busy ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
            <Loader2 size={14} className="animate-spin" />
            {busy}
          </p>
        ) : null}
      </div>

      <Dialog open={quitOpen} onOpenChange={setQuitOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>彻底退出</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            将立即停止 Daemon、Agent 和 Runtime，并取消登录自启。确定退出吗？
          </p>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setQuitOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setQuitOpen(false)
                void run('正在停止 Daemon…', () => controlPlane.quitDaemon(), '已退出。')
              }}
            >
              确定退出
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={updateOpen} onOpenChange={setUpdateOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>安装更新</DialogTitle>
          </DialogHeader>
          <p className="text-sm text-muted-foreground">
            安装会停止本机 Daemon、Agent 和 Runtime，更新后自动恢复。确定安装并重启吗？
          </p>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setUpdateOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                setUpdateOpen(false)
                void run('正在停止 Daemon 并安装…', () => controlPlane.applyUpdate(), '正在安装…')
              }}
            >
              安装并重启
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
