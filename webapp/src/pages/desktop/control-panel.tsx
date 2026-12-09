import { AlertTriangle, ChevronRight, Loader2, RefreshCw } from 'lucide-react'
import { useLocation, useNavigate } from 'react-router'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { ErrorDetailModal } from '@/components/error-detail-modal'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { LocalPanel } from './control-panel-local'
import { daemonConnected, readMode, remoteView } from './control-panel-model'
import { Card, DetailBlock, LinkRow, Section } from './control-panel-parts'
import { RemotePanel } from './control-panel-remote'
import { useControlPanel } from './use-control-panel'

/**
 * 本机控制面：组合本机/远程两个面板，持有页面级弹窗（失败详情、离开确认）与加载/错误门。
 * 状态、轮询与动作都在 useControlPanel 里，这里只做展示组合。
 */
export function ControlPanel() {
  const location = useLocation()
  const navigate = useNavigate()
  const appRuntime = useOptionalAppRuntime()
  const {
    status,
    statusError,
    localServer,
    localError,
    desktopSettings,
    sharing,
    busy,
    failure,
    dismissFailure,
    connectFailure,
    configuredState,
    localFailure,
    leaveOpen,
    setLeaveOpen,
    refreshing,
    refreshStatus,
    refreshLocalServer,
    manualRefresh,
    installLocal,
    startLocal,
    stopLocal,
    reconnectDaemon,
    connectOneClick,
    logoutToSwitchAccount,
    startDaemon,
    stopDaemon,
    toggleSharing,
    toggleKeepAwake,
    toggleRunAsAdmin,
    leave,
  } = useControlPanel()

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
            <LocalPanel
              localServer={localServer}
              localFailure={localFailure}
              busy={busy}
              sharing={sharing}
              desktopSettings={desktopSettings}
              daemonOnline={daemonConnected(status)}
              installLocal={installLocal}
              startLocal={startLocal}
              stopLocal={stopLocal}
              reconnectDaemon={reconnectDaemon}
              toggleSharing={toggleSharing}
              toggleKeepAwake={toggleKeepAwake}
              toggleRunAsAdmin={toggleRunAsAdmin}
            />
          ) : (
            <RemotePanel
              status={status}
              remote={remote}
              user={appRuntime?.user ?? null}
              connectFailure={connectFailure}
              busy={busy}
              desktopSettings={desktopSettings}
              startDaemon={startDaemon}
              stopDaemon={stopDaemon}
              logoutToSwitchAccount={logoutToSwitchAccount}
              toggleKeepAwake={toggleKeepAwake}
              toggleRunAsAdmin={toggleRunAsAdmin}
              onOneClick={() => void connectOneClick()}
              onManual={() => navigate('/desktop/connect')}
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
        onClose={dismissFailure}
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
