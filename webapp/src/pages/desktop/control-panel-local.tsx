import { ExternalLink, Loader2, Square } from 'lucide-react'
import { Button } from '@/components/ui'
import { APP_ENV, siteOrigin } from '@/constants/env'
import type { DesktopSettings, LocalServerStatus, SharingStatus } from '@/services/control-plane'
import { openLink } from '@/utils/open-link'
import {
  type LocalFailure,
  type LocalState,
  searchText,
  sharingHint,
  type Tone,
  urlIsLoopback,
} from './control-panel-model'
import {
  AddressRow,
  Card,
  DetailBlock,
  Dot,
  Mono,
  Muted,
  ProgressBar,
  Row,
  Section,
  SwitchRow,
} from './control-panel-parts'
import { ENV_UNSUPPORTED_TEXT } from './env-unsupported'

/** 装不了时的官网安装指引（独立文档页；页面暂未上线时 404 允许）。 */
const INSTALL_GUIDE_URL =
  (siteOrigin(APP_ENV) || 'https://code.ezboti.com') + '/docs/install-windows/'

interface LocalPanelProps {
  localServer: LocalServerStatus
  localFailure: LocalFailure | null
  busy: string | null
  sharing: SharingStatus | null
  desktopSettings: DesktopSettings | null
  daemonOnline: boolean
  installLocal: () => void
  startLocal: () => void
  stopLocal: () => void
  reconnectDaemon: () => void
  toggleSharing: (next: boolean) => void
  toggleKeepAwake: (checked: boolean) => void
  toggleRunAsAdmin: (checked: boolean) => void
}

/** 本机模式：本机服务、访问地址（含局域网共享）、后台运行。状态与动作由页面传入。 */
export function LocalPanel({
  localServer,
  localFailure,
  busy,
  sharing,
  desktopSettings,
  daemonOnline,
  installLocal,
  startLocal,
  stopLocal,
  reconnectDaemon,
  toggleSharing,
  toggleKeepAwake,
  toggleRunAsAdmin,
}: LocalPanelProps) {
  const running = localServer.running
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

  return (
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
                        void (localFailure?.kind === 'install' ? installLocal() : startLocal())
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
                      void (localFailure?.kind === 'install' ? installLocal() : startLocal())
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
                  hint={desktopSettings.canRunAsAdmin ? undefined : '需要管理员账号才能开启。'}
                  onCheckedChange={(checked) => void toggleRunAsAdmin(checked)}
                />
              </Card>
            </Section>
          ) : null}
        </>
      ) : null}
    </>
  )
}
