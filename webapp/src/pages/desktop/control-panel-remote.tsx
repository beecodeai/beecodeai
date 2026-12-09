import { Loader2 } from 'lucide-react'
import { Button } from '@/components/ui'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import type { ControlPlaneStatus, DesktopSettings } from '@/services/control-plane'
import type { RemoteConnectError } from '@/services/remote-computer'
import type { RemoteView } from './control-panel-model'
import {
  Card,
  CopyButton,
  Dot,
  FailureBanner,
  Mono,
  Row,
  Section,
  SwitchRow,
} from './control-panel-parts'

interface RemotePanelProps {
  status: ControlPlaneStatus
  remote: RemoteView | null
  user: HumanUser | null
  connectFailure: RemoteConnectError | null
  busy: string | null
  desktopSettings: DesktopSettings | null
  startDaemon: () => void
  stopDaemon: () => void
  logoutToSwitchAccount: () => void
  toggleKeepAwake: (checked: boolean) => void
  toggleRunAsAdmin: (checked: boolean) => void
  onOneClick: () => void
  onManual: () => void
}

/** 远程模式：接入器状态卡与后台运行；未接入时给接入卡。 */
export function RemotePanel({
  status,
  remote,
  user,
  connectFailure,
  busy,
  desktopSettings,
  startDaemon,
  stopDaemon,
  logoutToSwitchAccount,
  toggleKeepAwake,
  toggleRunAsAdmin,
  onOneClick,
  onManual,
}: RemotePanelProps) {
  if (!status.configured) {
    return (
      <ConnectPanel
        user={user}
        busy={busy === 'one-click'}
        failure={connectFailure}
        onOneClick={onOneClick}
        onManual={onManual}
        onLogout={logoutToSwitchAccount}
      />
    )
  }

  return (
    <>
      {remote ? (
        <Card>
          <div className="px-5 py-4">
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1.5">
                <Dot tone={remote.tone} />
                <span className="text-[14px] leading-5 text-muted-foreground">{remote.label}</span>
              </span>
              <div className="ml-auto shrink-0">
                {remote.spinner ? (
                  <Loader2 className="size-4 animate-spin text-muted-foreground" />
                ) : remote.action ? (
                  <Button
                    variant={remote.action === 'stop' ? 'secondary' : 'primary'}
                    size="sm"
                    disabled={busy !== null}
                    onClick={() => void (remote.action === 'stop' ? stopDaemon() : startDaemon())}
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
            <h2 className="mt-4 text-[22px] font-bold leading-7 text-foreground">{remote.title}</h2>
            <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{remote.description}</p>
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
