import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Input } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { useLocalRuntimeStatus } from '@/hooks/use-local-runtime'
import { errorText } from '@/lib/sdk'
import {
  hasLocalRuntime,
  isLocalServerUrl,
  LOCAL_SERVER_URL,
  localRuntime,
} from '@/services/local-runtime'
import { getServerUrl } from '@/services/server-url'
import {
  adbSummary,
  daemonSummary,
  entryAction,
  runtimeVersionLabel,
  serverSummary,
  serverTypeLabel,
} from './format'
import { LogDrawer } from './log-drawer'
import { Card, CopyRow, Hint, Row, StatusValue } from './parts'

/** 本机控制面：当前服务器、本机服务器、守护进程、设备控制、日志。 */
export function LocalPage({ standalone = false }: { standalone?: boolean }) {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const [serverUrl] = useState(() => getServerUrl())
  const local = hasLocalRuntime()
  const localUrl = isLocalServerUrl(serverUrl)
  const { status, error, refresh } = useLocalRuntimeStatus(local)
  const { copy, copied } = useClipboard()
  const [busy, setBusy] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [daemonCode, setDaemonCode] = useState('')
  const [daemonCodeError, setDaemonCodeError] = useState('')
  const [daemonCodeOpen, setDaemonCodeOpen] = useState(false)
  const [pairCode, setPairCode] = useState('')
  const [logOpen, setLogOpen] = useState(false)
  const [searchParams] = useSearchParams()
  const autoStartRequestedRef = useRef(searchParams.has('autostart'))
  const autoStartedRef = useRef(false)

  const server = status?.server
  const daemon = status?.daemon
  const adb = status?.adb
  const showLocalCards = local && (!serverUrl || localUrl)
  const summary = serverSummary(server?.state ?? 'idle')
  const enter = status
    ? entryAction({
        serverState: status.server.state,
        currentUrl: serverUrl,
        isLocalUrl: localUrl,
        appReady: runtime.status === 'ready',
      })
    : null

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

  // 从「开始使用 → 在本机创建服务器」进来时自动启动一次。
  useEffect(() => {
    if (!autoStartRequestedRef.current || autoStartedRef.current) return
    if (status?.server.state !== 'idle') return
    autoStartedRef.current = true
    void runAction('start', localRuntime.startServer)
    navigate('/local', { replace: true })
  }, [status, navigate, runAction])

  function handleEnter() {
    if (!serverUrl) {
      // 引导码随地址一起带过去：领取页自动填入、不展示输入项。
      runtime.handleSetupComplete(LOCAL_SERVER_URL, status?.server.bootstrapCode ?? undefined)
      // 交回 gate：状态会走到 bootstrap（或 login），由它渲染领取/登录页。
      navigate('/', { replace: true })
      return
    }
    runtime.retry()
    navigate('/', { replace: true })
  }

  return (
    <PageLayout className="bg-muted">
      <PageHeader title="本机" backButton={standalone ? undefined : true} />
      <main
        className="flex-1 space-y-2.5 overflow-auto p-3"
        style={{ paddingBottom: 'calc(0.75rem + var(--safe-area-bottom))' }}
      >
        {error && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">
            <span className="min-w-0">读取本机状态失败。</span>
            <Button variant="ghost" size="sm" onClick={refresh}>
              重试
            </Button>
          </div>
        )}
        {actionError && (
          <p className="rounded-xl bg-destructive/10 px-4 py-3 text-sm leading-5 text-destructive">
            {actionError}
          </p>
        )}

        <Card title="当前服务器">
          <Row label="服务器">
            <StatusValue
              summary={{
                label: serverTypeLabel(serverUrl, localUrl),
                tone: !serverUrl
                  ? 'idle'
                  : localUrl
                    ? summary.tone !== 'ok'
                      ? 'bad'
                      : runtime.status === 'ready'
                        ? 'ok'
                        : 'warn'
                    : 'ok',
              }}
            />
          </Row>
          {serverUrl && !localUrl && (
            <CopyRow
              label="地址"
              value={serverUrl}
              copied={copied}
              onCopy={() => void copy(serverUrl)}
            />
          )}
          <Row label="账号">{runtime.user?.displayName ?? '未登录'}</Row>
          {serverUrl && (
            <div className="mt-3 flex gap-2">
              <Button
                variant="secondary"
                className="flex-1"
                disabled={busy !== null}
                onClick={() => navigate('/local/leave')}
              >
                离开当前服务器
              </Button>
            </div>
          )}
        </Card>

        {showLocalCards && (
          <>
            <Card
              title="本机服务器"
              actions={
                server?.state === 'running' ? (
                  <>
                    {enter && (
                      <Button
                        variant="primary"
                        className="flex-1"
                        disabled={busy !== null}
                        onClick={handleEnter}
                      >
                        {enter === 'enter' ? '进入' : '重新连接'}
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      className="flex-1"
                      disabled={busy !== null}
                      onClick={() => void runAction('stop', localRuntime.stopServer)}
                    >
                      停止服务器
                    </Button>
                  </>
                ) : server?.state === 'installing' ? (
                  <Button
                    variant="secondary"
                    className="flex-1"
                    disabled={busy !== null}
                    onClick={() => void runAction('stop', localRuntime.stopServer)}
                  >
                    停止
                  </Button>
                ) : server?.state === 'failed' ? (
                  <>
                    <Button
                      variant="primary"
                      className="flex-1"
                      disabled={busy !== null}
                      onClick={() => void runAction('start', localRuntime.startServer)}
                    >
                      重试
                    </Button>
                    <Button
                      variant="secondary"
                      className="flex-1"
                      disabled={busy !== null}
                      onClick={() => setLogOpen(true)}
                    >
                      查看日志
                    </Button>
                  </>
                ) : (
                  <Button
                    variant="primary"
                    className="flex-1"
                    disabled={busy !== null || !local}
                    onClick={() => void runAction('start', localRuntime.startServer)}
                  >
                    启动
                  </Button>
                )
              }
            >
              <Row label="状态">
                <StatusValue summary={summary} />
              </Row>
              {server?.state === 'installing' &&
                server.detail &&
                server.detail !== summary.label && (
                  <Row label="当前步骤">
                    <span className="text-muted-foreground">{server.detail}</span>
                  </Row>
                )}
              {server?.state === 'failed' && (
                <Hint tone="error">{server.detail || '请查看日志了解原因。'}</Hint>
              )}
              {server?.state === 'running' &&
                (server.address ? (
                  <CopyRow
                    label="其他设备用"
                    value={server.address.replace(/^https?:\/\//, '')}
                    copied={copied}
                    onCopy={() => void copy(server.address ?? '')}
                  />
                ) : (
                  <Row label="管理地址">仅本机</Row>
                ))}
              <Row label="版本">{runtimeVersionLabel(status?.version)}</Row>
            </Card>

            <Card
              title="守护进程"
              actions={
                daemon?.state === 'running' ? (
                  <>
                    <Button
                      variant={server?.state === 'running' ? 'outline' : 'primary'}
                      className="flex-1"
                      disabled={busy !== null}
                      onClick={() => void runAction('stop-daemon', localRuntime.stopDaemon)}
                    >
                      停止守护进程
                    </Button>
                    <Button
                      variant="ghost"
                      className="shrink-0 px-3"
                      disabled={busy !== null}
                      onClick={() => setDaemonCodeOpen((open) => !open)}
                    >
                      更换配置码
                    </Button>
                  </>
                ) : daemon?.state === 'stopped' ? (
                  <>
                    <Button
                      variant={server?.state === 'running' ? 'outline' : 'primary'}
                      className="flex-1"
                      disabled={busy !== null}
                      onClick={() => void runAction('start-daemon', localRuntime.startDaemon)}
                    >
                      启动守护进程
                    </Button>
                    <Button
                      variant="ghost"
                      className="shrink-0 px-3"
                      disabled={busy !== null}
                      onClick={() => setDaemonCodeOpen((open) => !open)}
                    >
                      更换配置码
                    </Button>
                  </>
                ) : null
              }
            >
              <Row label="状态">
                <StatusValue summary={daemonSummary(daemon?.state ?? 'unconfigured')} />
              </Row>
              {daemon?.computerId != null && <Row label="电脑编号">{daemon.computerId}</Row>}
              {daemon?.detail && <Hint tone="error">{daemon.detail}</Hint>}
              {(daemon?.state === 'unconfigured' || daemonCodeOpen) && (
                <>
                  <Hint>
                    {daemon?.state === 'unconfigured'
                      ? '粘贴服务器上的配置码，把这台手机接入。配置码在「我的 → 电脑 → 管理员电脑」的安装页里。'
                      : '换码会先停掉当前守护进程，再用新配置启动。'}
                  </Hint>
                  <div className="mt-3 space-y-2">
                    {daemonCodeError && <Hint tone="error">{daemonCodeError}</Hint>}
                    <Input
                      value={daemonCode}
                      onChange={(event) => {
                        setDaemonCode(event.target.value)
                        setDaemonCodeError('')
                      }}
                      placeholder="粘贴配置码"
                      autoComplete="off"
                      spellCheck={false}
                      disabled={busy !== null}
                    />
                    <Button
                      variant={server?.state === 'running' ? 'outline' : 'primary'}
                      className="w-full"
                      disabled={busy !== null}
                      onClick={() => {
                        // 空值不禁用按钮（禁用会一直发灰，看着像不可用），点了再提示。
                        if (!daemonCode.trim()) {
                          setDaemonCodeError('请先粘贴配置码')
                          return
                        }
                        setDaemonCodeError('')
                        void runAction('connect-daemon', async () => {
                          await localRuntime.connectDaemon(daemonCode.trim())
                          setDaemonCode('')
                          setDaemonCodeOpen(false)
                        })
                      }}
                    >
                      连接
                    </Button>
                  </div>
                </>
              )}
            </Card>

            {adb && (
              <Card
                title="设备控制"
                actions={
                  !adb.available || adb.state === 'connected' || adb.state === 'not_ready' ? (
                    adb.state === 'connected' ? (
                      <Button
                        variant="secondary"
                        className="flex-1"
                        disabled={busy !== null}
                        onClick={() => void runAction('adb-refresh', localRuntime.refreshAdb)}
                      >
                        重新检测
                      </Button>
                    ) : null
                  ) : adb.state === 'waiting_pair' ? (
                    <>
                      <Input
                        value={pairCode}
                        onChange={(event) =>
                          setPairCode(event.target.value.replace(/\D/g, '').slice(0, 6))
                        }
                        placeholder="6 位配对码"
                        inputMode="numeric"
                        autoComplete="off"
                        disabled={busy !== null}
                        className="min-w-0 flex-1"
                      />
                      <Button
                        variant="primary"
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
                    </>
                  ) : adb.state === 'off' ? (
                    <Button
                      variant="secondary"
                      className="flex-1"
                      disabled={busy !== null}
                      onClick={() =>
                        void runAction('adb-settings', localRuntime.openDeveloperSettings)
                      }
                    >
                      去开启无线调试
                    </Button>
                  ) : (
                    <Button
                      variant="secondary"
                      className="flex-1"
                      disabled={busy !== null}
                      onClick={() => void runAction('adb-refresh', localRuntime.refreshAdb)}
                    >
                      重新检测
                    </Button>
                  )
                }
              >
                <Row label="状态">
                  <StatusValue
                    summary={adbSummary(adb.available, adb.state, server?.state === 'running')}
                  />
                </Row>
                {(adb.state === 'connected' ||
                  adb.state === 'off' ||
                  adb.state === 'disconnected') &&
                  adb.detail && <Hint>{adb.detail}</Hint>}
                {adb.state === 'waiting_pair' && (
                  <Hint>
                    先和「设置」分屏（或开小窗），在「无线调试」里点「使用配对码配对设备」，再输入 6
                    位配对码。
                  </Hint>
                )}
                {adb.state === 'connected' && (
                  <Hint>智能体可以通过 ADB 操作这台手机：截图、点按、安装应用。</Hint>
                )}
                {adb.state === 'off' && adb.available && (
                  <Hint>开启后，智能体可以通过 ADB 操作这台手机：截图、点按、安装应用。</Hint>
                )}
              </Card>
            )}

            <Card title="日志">
              <div className="flex gap-2">
                <Button
                  variant="secondary"
                  className="flex-1"
                  disabled={busy !== null}
                  onClick={() => setLogOpen(true)}
                >
                  查看日志
                </Button>
              </div>
            </Card>
          </>
        )}
      </main>
      {local && <LogDrawer open={logOpen} onOpenChange={setLogOpen} />}
    </PageLayout>
  )
}
