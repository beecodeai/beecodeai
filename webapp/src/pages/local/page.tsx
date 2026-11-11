import { Check, ChevronRight, Copy, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { useLocalRuntimeStatus } from '@/hooks/use-local-runtime'
import { errorText } from '@/lib/sdk'
import { prepareDaemonInstallConfig } from '@/services/daemon-install'
import {
  hasLocalRuntime,
  isLocalServerUrl,
  LOCAL_SERVER_URL,
  type LocalDaemonState,
  type LocalServerState,
  localRuntime,
} from '@/services/local-runtime'
import { getServerUrl } from '@/services/server-url'
import { LogDrawer } from './log-drawer'

type Tone = 'ok' | 'warn' | 'bad' | 'idle'

function Dot({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  const color =
    tone === 'ok'
      ? 'bg-success'
      : tone === 'warn'
        ? 'bg-amber-500'
        : tone === 'bad'
          ? 'bg-destructive'
          : 'bg-muted-foreground/40'
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[13px] text-muted-foreground">
      <span className={`size-1.5 shrink-0 rounded-full ${color}`} />
      {children}
    </span>
  )
}

function StatusRow({ children, action }: { children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-3 px-4 py-4 sm:px-5">
      <p className="shrink-0 text-[17px] leading-6 text-foreground">运行状态</p>
      <div className="flex min-w-0 items-center">{children}</div>
      {action ? <div className="ml-auto flex shrink-0 items-center">{action}</div> : null}
    </div>
  )
}

function Row({
  label,
  description,
  children,
}: {
  label: string
  description?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div className="flex items-center justify-between gap-3 px-4 py-3.5 sm:px-5">
      <div className="min-w-0">
        <p className="text-[17px] leading-6 text-foreground">{label}</p>
        {description ? (
          <p className="mt-0.5 text-[15px] leading-6 text-muted-foreground">{description}</p>
        ) : null}
      </div>
      {children ? <div className="flex shrink-0 items-center gap-2">{children}</div> : null}
    </div>
  )
}

function CopyValue({ value }: { value: string }) {
  const { copy, copied } = useClipboard()
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="text-scroll max-w-[220px] font-mono text-xs text-foreground">{value}</span>
      <button
        type="button"
        aria-label="复制地址"
        className="flex size-7 shrink-0 items-center justify-center rounded-md text-primary hover:bg-muted"
        onClick={() => void copy(value)}
      >
        {copied ? <Check size={15} /> : <Copy size={15} />}
      </button>
    </span>
  )
}

function daemonLabel(state: LocalDaemonState): { label: string; tone: Tone } {
  switch (state) {
    case 'running':
      return { label: '运行中', tone: 'ok' }
    case 'starting':
      return { label: '连接中', tone: 'warn' }
    case 'stopped':
      return { label: '已停止', tone: 'bad' }
    default:
      return { label: '未配置', tone: 'idle' }
  }
}

function serverLabel(state: LocalServerState, installed: boolean): { label: string; tone: Tone } {
  switch (state) {
    case 'running':
      return { label: '运行中', tone: 'ok' }
    case 'installing':
      return { label: '安装中', tone: 'warn' }
    case 'failed':
      return installed ? { label: '未运行', tone: 'bad' } : { label: '未安装', tone: 'bad' }
    default:
      return installed ? { label: '未运行', tone: 'idle' } : { label: '未安装', tone: 'idle' }
  }
}

export function LocalPage({ standalone = false }: { standalone?: boolean }) {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const [serverUrl] = useState(() => getServerUrl())
  const local = hasLocalRuntime()
  const { status, error, refresh } = useLocalRuntimeStatus(local)
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [code, setCode] = useState('')
  const [preparedCode, setPreparedCode] = useState('')
  const [codeMeta, setCodeMeta] = useState<{
    name: string
    computerId: number
    serverUrl: string
    expiresAt: number
  } | null>(null)
  const [codeError, setCodeError] = useState('')
  const [configOpen, setConfigOpen] = useState(false)
  const [pairCode, setPairCode] = useState('')
  const [logOpen, setLogOpen] = useState(false)
  const [exitOpen, setExitOpen] = useState(false)
  const [searchParams] = useSearchParams()
  const autoStartRequestedRef = useRef(searchParams.has('autostart'))
  const autoStartedRef = useRef(false)

  const server = status?.server
  const daemon = status?.daemon
  // 退出要求服务器和守护进程都停下：还在跑（含启动中）就先提示，不在退出里顺手停掉。
  const exitBlocked =
    server?.state === 'running' || daemon?.state === 'running' || daemon?.state === 'starting'
  const adb = status?.adb
  const localUrl = isLocalServerUrl(serverUrl, server?.address)
  const remote = Boolean(serverUrl && !localUrl)
  const serverInfo = serverLabel(server?.state ?? 'idle', server?.installed ?? false)
  const daemonInfo = daemonLabel(daemon?.state ?? 'unconfigured')
  const currentServer = remote && serverUrl ? serverUrl : LOCAL_SERVER_URL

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

  useEffect(() => {
    if (!autoStartRequestedRef.current || autoStartedRef.current) return
    if (server?.state !== 'idle') return
    autoStartedRef.current = true
    void runAction('start', localRuntime.startServer)
    navigate('/local', { replace: true })
  }, [server, navigate, runAction])

  const start = useCallback(() => {
    void runAction('start', async () => {
      await localRuntime.startServer()
      const next = await localRuntime.status()
      if (!getServerUrl() || isLocalServerUrl(getServerUrl(), next.server.address)) {
        runtime.handleSetupComplete(LOCAL_SERVER_URL, next.server.bootstrapCode ?? undefined)
        navigate('/', { replace: true })
      }
    })
  }, [navigate, runAction, runtime])

  const configure = useCallback(() => {
    const value = code.trim()
    if (!value) {
      setCodeError('请先粘贴配置码')
      return
    }
    void runAction('configure', async () => {
      const prepared = await prepareDaemonInstallConfig(value, currentServer)
      setPreparedCode(prepared.code)
      setCodeMeta(prepared)
      setCode('')
      setCodeError('')
    })
  }, [code, currentServer, runAction])

  const confirmConfigure = useCallback(() => {
    if (!preparedCode) return
    void runAction('configure-confirm', async () => {
      await localRuntime.connectDaemon(preparedCode)
      setPreparedCode('')
      setCodeMeta(null)
      setConfigOpen(false)
    })
  }, [preparedCode, runAction])

  const exit = useCallback(() => {
    void runAction('exit', async () => {
      await runtime.leaveServer()
      navigate('/', { replace: true })
    })
  }, [navigate, runAction, runtime])

  const serverAction = remote ? null : (
    <>
      {server?.state === 'running' ? (
        <Button
          variant="primary"
          size="sm"
          disabled={busy !== null}
          onClick={() => void runAction('stop', localRuntime.stopServer)}
        >
          停止服务器
        </Button>
      ) : server?.state === 'installing' ? null : server?.state === 'failed' ? (
        <Button variant="primary" size="sm" disabled={busy !== null} onClick={start}>
          {server.installed ? '启动服务器' : '重新安装'}
        </Button>
      ) : server?.installed ? (
        <Button variant="primary" size="sm" disabled={busy !== null} onClick={start}>
          启动服务器
        </Button>
      ) : (
        <Button variant="primary" size="sm" disabled={busy !== null} onClick={start}>
          一键安装
        </Button>
      )}
    </>
  )

  return (
    <PageLayout className="bg-muted">
      <PageHeader
        title="本机"
        backButton={standalone ? undefined : true}
        className="[&_h1]:text-[22px]"
      />
      <main
        className="flex-1 space-y-6 overflow-auto p-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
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

        <section>
          <h2 className="mb-3 text-xl font-semibold text-foreground">服务器</h2>
          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
            <StatusRow action={serverAction}>
              <Dot tone={remote ? 'ok' : serverInfo.tone}>
                {remote ? '已连接' : serverInfo.label}
              </Dot>
            </StatusRow>
            <Row label={remote ? '地址' : '访问地址'}>
              {remote ? (
                <CopyValue value={serverUrl ?? ''} />
              ) : server?.state !== 'running' ? (
                <span className="text-xs text-muted-foreground">—</span>
              ) : server.address ? (
                <CopyValue value={server.address} />
              ) : (
                <span className="text-xs text-muted-foreground">仅本机</span>
              )}
            </Row>
            <Row label="版本">
              <span className="text-scroll max-w-[220px] font-mono text-xs text-foreground">
                {remote
                  ? runtime.serverBuild.state === 'ready'
                    ? runtime.serverBuild.buildId
                    : '—'
                  : server?.state === 'running'
                    ? status?.version
                    : '—'}
              </span>
            </Row>
            {!remote && server?.state === 'running' && server.bootstrapCode ? (
              <Row
                label="登录码"
                description="第一次打开管理界面时填这个登录码，设置管理员后失效。"
              >
                <span className="font-mono text-sm tracking-wider">{server.bootstrapCode}</span>
              </Row>
            ) : null}
            {!remote && server?.state === 'failed' && server.detail ? (
              <p className="px-4 pb-4 text-[15px] leading-6 text-destructive sm:px-5">
                {server.detail}
              </p>
            ) : null}
            {!remote && server?.state === 'installing' ? (
              <p className="flex items-center gap-2 px-4 pb-4 text-[15px] leading-6 text-muted-foreground sm:px-5">
                <Loader2 className="size-4 animate-spin" />
                {server.detail || '正在安装，请不要关闭窗口。'}
              </p>
            ) : null}
            {!remote && !server?.installed && server?.detail && server.state !== 'failed' ? (
              <p className="px-4 pb-4 text-[15px] leading-6 text-muted-foreground sm:px-5">
                {server.detail}
              </p>
            ) : null}
          </div>
        </section>

        <section>
          <h2 className="mb-3 text-xl font-semibold text-foreground">守护进程</h2>
          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
            <StatusRow
              action={
                daemon?.state === 'running' ? (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void runAction('stop-daemon', localRuntime.stopDaemon)}
                  >
                    停止
                  </Button>
                ) : daemon?.state === 'stopped' ? (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void runAction('start-daemon', localRuntime.startDaemon)}
                  >
                    启动
                  </Button>
                ) : daemon?.state === 'starting' ? (
                  <Loader2 className="size-4 animate-spin text-muted-foreground" />
                ) : null
              }
            >
              <Dot tone={daemonInfo.tone}>{daemonInfo.label}</Dot>
            </StatusRow>

            {daemon?.state === 'unconfigured' ? (
              <div className="px-4 py-4 sm:px-5">
                <p className="text-[15px] leading-6 text-muted-foreground">
                  打开「我的 → 电脑」里的这台电脑，在「在电脑上安装」或「重新安装」区域复制配置码。
                </p>
                <div className="mt-3 flex items-center gap-2">
                  <Input
                    value={code}
                    onChange={(event) => {
                      setCode(event.target.value)
                      setCodeError('')
                      setCodeMeta(null)
                      setPreparedCode('')
                    }}
                    placeholder="粘贴配置码"
                    autoComplete="off"
                    spellCheck={false}
                    className="min-w-0 flex-1"
                  />
                  <Button variant="primary" size="lg" disabled={busy !== null} onClick={configure}>
                    配置
                  </Button>
                </div>
                {codeError ? (
                  <p className="mt-2 text-[13px] leading-5 text-destructive">{codeError}</p>
                ) : null}
                {codeMeta ? (
                  <div className="mt-3 rounded-lg bg-muted/60 p-3 text-[13px] leading-5 text-muted-foreground">
                    <p>
                      配置码属于「{codeMeta.name}」（编号 {codeMeta.computerId}）。
                    </p>
                    <p className="mt-0.5">守护进程将连接：{codeMeta.serverUrl}</p>
                    <p className="mt-0.5">
                      有效期至 {new Date(codeMeta.expiresAt).toLocaleString()}
                    </p>
                    <Button
                      variant="primary"
                      className="mt-3 w-full"
                      disabled={busy !== null}
                      onClick={confirmConfigure}
                    >
                      确认配置
                    </Button>
                  </div>
                ) : null}
                {daemon.detail ? (
                  <p className="mt-2 text-[13px] leading-5 text-destructive">{daemon.detail}</p>
                ) : null}
              </div>
            ) : (
              <>
                <Row
                  label="接入配置"
                  description={`电脑编号 ${daemon?.computerId ?? '—'}。换服务器或换配置码时用。`}
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => setConfigOpen((open) => !open)}
                  >
                    配置
                  </Button>
                </Row>
                <Row label="版本">
                  <span className="text-scroll max-w-[220px] font-mono text-xs text-foreground">
                    {status?.version ?? '—'}
                  </span>
                </Row>
                {daemon?.detail ? (
                  <p className="px-4 pb-4 text-[15px] leading-6 text-destructive sm:px-5">
                    {daemon.detail}
                  </p>
                ) : null}
                {configOpen ? (
                  <div className="px-4 py-4 sm:px-5">
                    <p className="text-[15px] leading-6 text-muted-foreground">
                      粘贴新的配置码；确认后会先停当前守护进程，再换码启动。
                    </p>
                    <div className="mt-3 flex items-center gap-2">
                      <Input
                        value={code}
                        onChange={(event) => {
                          setCode(event.target.value)
                          setCodeError('')
                          setCodeMeta(null)
                          setPreparedCode('')
                        }}
                        placeholder="粘贴配置码"
                        autoComplete="off"
                        spellCheck={false}
                        className="min-w-0 flex-1"
                      />
                      <Button
                        variant="primary"
                        size="lg"
                        disabled={busy !== null}
                        onClick={configure}
                      >
                        配置
                      </Button>
                    </div>
                    {codeError ? (
                      <p className="mt-2 text-[13px] leading-5 text-destructive">{codeError}</p>
                    ) : null}
                    {codeMeta ? (
                      <div className="mt-3 rounded-lg bg-muted/60 p-3 text-[13px] leading-5 text-muted-foreground">
                        <p>
                          配置码属于「{codeMeta.name}」（编号 {codeMeta.computerId}）。
                        </p>
                        <p className="mt-0.5">守护进程将连接：{codeMeta.serverUrl}</p>
                        <p className="mt-0.5">
                          有效期至 {new Date(codeMeta.expiresAt).toLocaleString()}
                        </p>
                        <Button
                          variant="primary"
                          className="mt-3 w-full"
                          disabled={busy !== null}
                          onClick={confirmConfigure}
                        >
                          确认配置
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
                {adb ? (
                  <div className="px-4 py-4 sm:px-5">
                    <div className="flex items-center gap-3">
                      <p className="shrink-0 text-[17px] leading-6 text-foreground">设备控制</p>
                      <Dot
                        tone={
                          adb.state === 'connected'
                            ? 'ok'
                            : adb.state === 'off'
                              ? 'idle'
                              : adb.state === 'waiting_pair'
                                ? 'warn'
                                : 'warn'
                        }
                      >
                        {adb.state === 'connected'
                          ? '已连接'
                          : adb.state === 'off'
                            ? '未开启'
                            : adb.state === 'waiting_pair'
                              ? '等待配对'
                              : '未连接'}
                      </Dot>
                      {adb.state !== 'waiting_pair' ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          className="ml-auto"
                          disabled={busy !== null}
                          onClick={() =>
                            adb.state === 'off'
                              ? void runAction('adb-settings', localRuntime.openDeveloperSettings)
                              : void runAction('adb-refresh', localRuntime.refreshAdb)
                          }
                        >
                          {adb.state === 'off' ? '去开启无线调试' : '检测'}
                        </Button>
                      ) : null}
                    </div>
                    <p className="mt-1 text-[15px] leading-6 text-muted-foreground">
                      {adb.state === 'connected'
                        ? '智能体可以通过 ADB 操作这台手机：截图、点按、安装应用。'
                        : adb.state === 'waiting_pair'
                          ? '先和「设置」分屏（或开小窗），在「无线调试」里点「使用配对码配对设备」，再输入 6 位配对码。'
                          : adb.state === 'off'
                            ? '开启后，智能体可以通过 ADB 操作这台手机：截图、点按、安装应用。'
                            : '无线调试已开启，但没有连上。检查手机和电脑是否在同一网络，再检测。'}
                    </p>
                    {adb.state === 'waiting_pair' ? (
                      <div className="mt-3 flex items-center gap-2">
                        <Input
                          value={pairCode}
                          onChange={(event) =>
                            setPairCode(event.target.value.replace(/\D/g, '').slice(0, 6))
                          }
                          placeholder="6 位配对码"
                          inputMode="numeric"
                          autoComplete="off"
                          className="min-w-0 flex-1"
                        />
                        <Button
                          variant="primary"
                          size="lg"
                          disabled={busy !== null || pairCode.length !== 6}
                          onClick={() =>
                            void runAction('adb-pair', async () => {
                              await localRuntime.pairAdb(pairCode)
                              setPairCode('')
                            })
                          }
                        >
                          配对
                        </Button>
                      </div>
                    ) : null}
                  </div>
                ) : null}
              </>
            )}
          </div>
        </section>

        <section>
          <h2 className="mb-3 text-xl font-semibold text-foreground">其他</h2>
          <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
            <button
              type="button"
              className="flex w-full items-center justify-between gap-4 px-4 py-4 text-left hover:bg-muted/50 sm:px-5"
              onClick={() => setLogOpen(true)}
            >
              <span>
                <span className="block text-[17px] leading-6 text-foreground">运行日志</span>
                <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
                  包含服务器和守护进程最近的运行记录。
                </span>
              </span>
              <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
            </button>
            <button
              type="button"
              className="flex w-full items-center justify-between gap-4 px-4 py-4 text-left text-destructive hover:bg-muted/50 sm:px-5"
              disabled={busy !== null}
              onClick={() => setExitOpen(true)}
            >
              <span>
                <span className="block text-[17px] leading-6">退出服务器</span>
                <span className="mt-0.5 block text-[15px] leading-6 text-muted-foreground">
                  退出登录并清除服务器地址和守护进程配置；服务器上的数据不会删除。
                </span>
              </span>
              <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
            </button>
          </div>
        </section>
      </main>
      {local ? <LogDrawer open={logOpen} onOpenChange={setLogOpen} /> : null}
      <Drawer open={exitOpen} onOpenChange={setExitOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{exitBlocked ? '先停止再退出' : '退出服务器？'}</DrawerTitle>
            <DrawerDescription className="mt-1.5">
              {exitBlocked
                ? '本机服务器或守护进程还在运行，先停止再退出。'
                : '退出后，这台设备会退出登录，并清除服务器地址和守护进程配置。服务器上的任务和数据不会删除。'}
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter className="px-5 pb-[calc(1.25rem+var(--safe-area-bottom))] pt-4">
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
                  onClick={() => {
                    setExitOpen(false)
                    exit()
                  }}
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
    </PageLayout>
  )
}
