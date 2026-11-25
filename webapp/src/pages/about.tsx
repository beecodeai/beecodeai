import { Check, ChevronRight, Copy, Loader2 } from 'lucide-react'
import { type ReactNode, useEffect, useRef, useState } from 'react'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { APP_ENV, deploymentDisplayName, hostDisplayName, siteOrigin } from '@/constants/env'
import { useClipboard } from '@/hooks/use-clipboard'
import { useHostMode } from '@/hooks/use-host-mode'
import { buildId, compareBuildIds } from '@/lib/build-id'
import { errorText } from '@/lib/sdk'
import { useCloudConfig } from '@/services/cloud-config'
import { controlPlane, type UpdateStatus } from '@/services/control-plane'
import { hasLocalRuntime } from '@/services/local-runtime'
import { openLink } from '@/utils/open-link'
import { isMacosTauri, isTauri } from '@/utils/platform'

export function AboutPage() {
  const { serverBuild } = useAppRuntime()
  // 接入模式下本机服务器不参与，这一行不该显示成「不可用」。
  const hostMode = useHostMode()
  const showHostServer = !hasLocalRuntime() || hostMode !== 'daemon'
  const { manifest, status } = useCloudConfig()
  // macOS 不提供客户端自动更新，整块不显示；Windows 正式包保留。
  const showUpdate = isTauri() && !hasLocalRuntime() && !isMacosTauri()
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [availableVersion, setAvailableVersion] = useState<string | null>(null)
  const [downloadedVersion, setDownloadedVersion] = useState<string | null>(null)
  const [checked, setChecked] = useState(false)
  const [installOpen, setInstallOpen] = useState(false)
  const [serverUpdateOpen, setServerUpdateOpen] = useState(false)
  const serverUpdateTriggerRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!showUpdate) return
    void controlPlane
      .updateStatus()
      .then((value) => {
        setUpdate(value)
        if (value.pendingVersion) setDownloadedVersion(value.pendingVersion)
      })
      .catch((cause) => setUpdateError(errorText(cause)))
  }, [showUpdate])

  async function checkUpdate() {
    if (checking) return
    setChecking(true)
    setUpdateError(null)
    try {
      const result = await controlPlane.checkUpdate()
      setAvailableVersion(result.availableVersion)
      setChecked(true)
      const value = await controlPlane.updateStatus()
      setUpdate(value)
      if (value.pendingVersion) setDownloadedVersion(value.pendingVersion)
    } catch (cause) {
      setUpdateError(errorText(cause))
    } finally {
      setChecking(false)
    }
  }

  async function downloadUpdate() {
    if (checking) return
    setChecking(true)
    setUpdateError(null)
    try {
      const result = await controlPlane.downloadUpdate()
      setDownloadedVersion(result.version)
      setAvailableVersion(null)
    } catch (cause) {
      setUpdateError(errorText(cause))
    } finally {
      setChecking(false)
    }
  }

  async function installUpdate() {
    setInstallOpen(false)
    try {
      await controlPlane.applyUpdate()
    } catch (cause) {
      setUpdateError(errorText(cause))
    }
  }

  const legalOrigin = siteOrigin(APP_ENV) || 'https://code.ezboti.com'

  const serverText =
    serverBuild.state === 'loading'
      ? '正在读取…'
      : serverBuild.state === 'unavailable'
        ? '不可用'
        : (serverBuild.buildId ?? '开发构建')

  let updateDescription = '点击检查更新，确认是否有新版本。'
  let updateAction: ReactNode = (
    <Button size="sm" variant="secondary" onClick={() => void checkUpdate()}>
      检查更新
    </Button>
  )
  if (checking) {
    updateDescription = '正在检查更新…'
    updateAction = <Loader2 className="size-4 animate-spin text-muted-foreground" />
  } else if (updateError) {
    updateDescription = '更新源不可用，暂时不能检查更新。' + updateError
    updateAction = (
      <Button size="sm" variant="secondary" onClick={() => void checkUpdate()}>
        重试
      </Button>
    )
  } else if (!update) {
    updateDescription = '正在读取更新信息…'
    updateAction = <Loader2 className="size-4 animate-spin text-muted-foreground" />
  } else if (!update.supported) {
    updateDescription = '当前是开发构建，不能自动更新。'
    updateAction = null
  } else if (!update.feedConfigured) {
    updateDescription =
      update.feedErrorKind === 'invalid'
        ? '更新源地址无效，无法检查更新。'
        : '没有读到服务器地址，暂时无法检查更新。'
    updateAction = null
  } else if (downloadedVersion) {
    updateDescription = '新版本 ' + downloadedVersion + ' 已下载，重启后安装。'
    updateAction = (
      <Button size="sm" onClick={() => setInstallOpen(true)}>
        安装并重启
      </Button>
    )
  } else if (availableVersion) {
    updateDescription = '新版本 ' + availableVersion + '。'
    updateAction = (
      <Button size="sm" onClick={() => void downloadUpdate()}>
        下载
      </Button>
    )
  } else if (checked) {
    updateDescription = '已是最新版本。'
  }

  const latestBuildId = typeof manifest?.latestBuildId === 'string' ? manifest.latestBuildId : null
  const currentServerBuildId = serverBuild.state === 'ready' ? serverBuild.buildId : undefined
  const serverUpdate =
    currentServerBuildId && latestBuildId
      ? compareBuildIds(currentServerBuildId, latestBuildId)
      : 'unknown'
  const showServerUpdate =
    status !== 'loading' &&
    !hasLocalRuntime() &&
    (serverUpdate === 'older' || serverUpdate === 'same')

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader title="关于" backButton fallbackPath="/help" />
      <div
        className="flex-1 overflow-auto space-y-4 px-4 py-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <div className="flex flex-col items-center pb-2 pt-6">
          <img src="/favicon.svg" alt="" className="h-[76px] w-[76px] rounded-[17px] shadow-sm" />
          <p className="mt-3.5 text-xl font-bold text-foreground">
            {hasLocalRuntime()
              ? hostDisplayName(APP_ENV)
              : deploymentDisplayName(
                  serverBuild.state === 'ready' ? (serverBuild.deployment ?? null) : null,
                )}
          </p>
          <p className="mt-1.5 text-sm text-muted-foreground">指挥你的 AI 编程团队</p>
        </div>

        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <BuildRow label="客户端" value={buildId ?? '开发构建'} copyValue={buildId} />
          {showHostServer ? (
            <BuildRow
              label={hasLocalRuntime() ? '本机服务' : '服务器'}
              value={serverText}
              copyValue={serverBuild.state === 'ready' ? serverBuild.buildId : undefined}
              state={serverBuild.state === 'ready' ? 'neutral' : serverBuild.state}
            />
          ) : null}
        </ul>

        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <LegalRow label="服务协议" href={`${legalOrigin}/terms/`} />
          <LegalRow label="隐私政策" href={`${legalOrigin}/privacy/`} />
          <LegalRow label="开源条款" href={`${legalOrigin}/open-source/`} />
        </ul>

        {showUpdate || showServerUpdate ? (
          <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
            {showUpdate ? (
              <li className="flex items-start justify-between gap-4 px-4 py-4">
                <span className="min-w-0">
                  <span className="block text-[17px] text-foreground">客户端更新</span>
                  <span className="mt-0.5 block text-sm leading-5 text-muted-foreground">
                    {updateDescription}
                  </span>
                </span>
                <span className="shrink-0 pt-0.5">{updateAction}</span>
              </li>
            ) : null}
            {showServerUpdate ? (
              <li className="flex items-start justify-between gap-4 px-4 py-4">
                <span className="min-w-0">
                  <span className="block text-[17px] text-foreground">服务器更新</span>
                  <span className="mt-0.5 block text-sm leading-5 text-muted-foreground">
                    {serverUpdate === 'older' ? '有新版本可用，需要管理员更新。' : '已是最新版本。'}
                  </span>
                </span>
                {serverUpdate === 'older' ? (
                  <span className="shrink-0 pt-0.5">
                    <Button
                      ref={serverUpdateTriggerRef}
                      size="sm"
                      variant="secondary"
                      aria-label="如何更新服务器"
                      onClick={() => setServerUpdateOpen(true)}
                    >
                      如何更新
                    </Button>
                  </span>
                ) : null}
              </li>
            ) : null}
          </ul>
        ) : null}
      </div>
      <Dialog open={installOpen} onOpenChange={setInstallOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>安装更新</DialogTitle>
            <DialogDescription className="mt-2">
              安装会停止接入器和正在运行的任务，更新完成后自动恢复。确定安装并重启吗？
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end sm:space-x-0">
            <Button
              variant="secondary"
              className="w-full sm:w-auto"
              onClick={() => setInstallOpen(false)}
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
      <Dialog open={serverUpdateOpen} onOpenChange={setServerUpdateOpen}>
        <DialogContent
          className="w-[calc(100%-2rem)] sm:w-full"
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            serverUpdateTriggerRef.current?.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>更新服务器</DialogTitle>
            <DialogDescription className="mt-2 leading-6">服务器有新版本可用。</DialogDescription>
          </DialogHeader>
          <ul className="mt-4 divide-y divide-border rounded-lg bg-muted/60 px-4">
            <li className="flex items-center justify-between gap-3 py-3">
              <span className="shrink-0 text-sm text-muted-foreground">当前版本</span>
              <span className="text-scroll min-w-0 font-mono text-xs leading-6 text-foreground">
                {currentServerBuildId}
              </span>
            </li>
            <li className="flex items-center justify-between gap-3 py-3">
              <span className="shrink-0 text-sm text-muted-foreground">最新版本</span>
              <span className="text-scroll min-w-0 font-mono text-xs leading-6 text-foreground">
                {latestBuildId}
              </span>
            </li>
          </ul>
          <div className="mt-4 space-y-2 text-sm leading-6 text-muted-foreground">
            <p>服务器是自行部署的，客户端不能直接升级。请联系服务器管理员更新。</p>
            <p>管理员下载新版本安装程序并重新运行即可，配置和数据会保留。</p>
            <p>更新会重启服务，运行中的任务会短暂中断。</p>
          </div>
          <DialogFooter className="mt-6">
            <Button variant="secondary" onClick={() => setServerUpdateOpen(false)}>
              知道了
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageLayout>
  )
}

function LegalRow({ label, href }: { label: string; href: string }) {
  return (
    <li>
      <button
        type="button"
        className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-[17px] text-foreground transition-colors active:bg-muted"
        onClick={() => void openLink(href)}
      >
        <span>{label}</span>
        <ChevronRight size={18} className="text-muted-foreground/50" />
      </button>
    </li>
  )
}

interface BuildRowProps {
  label: string
  value: string
  copyValue?: string
  state?: 'neutral' | 'loading' | 'unavailable'
}

/**
 * build id 是 27 位定长技术值：桌面单行（超长横向滚动）；主机版手机 label 一行、
 * 完整值下一行，不 break-all、不截断（任务 44737 的 B 设计）。
 */
function BuildRow({ label, value, copyValue, state = 'neutral' }: BuildRowProps) {
  const { copy, copied } = useClipboard()
  const mobile = hasLocalRuntime()
  const valueColor =
    state === 'unavailable'
      ? 'text-destructive'
      : state === 'loading'
        ? 'text-muted-foreground'
        : 'text-foreground'
  const copyButton = copyValue ? (
    <button
      type="button"
      aria-label={copied ? `已复制${label}版本号` : `复制${label}版本号`}
      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-primary transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-offset-2"
      onClick={() => void copy(copyValue)}
    >
      {copied ? <Check size={16} /> : <Copy size={16} />}
    </button>
  ) : (
    <span aria-hidden className="h-7 w-7 shrink-0" />
  )

  if (mobile) {
    return (
      <li className="px-4 py-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[17px] text-foreground">{label}</span>
          {copyButton}
        </div>
        <p className={`text-scroll mt-1 font-mono text-xs leading-6 ${valueColor}`}>{value}</p>
      </li>
    )
  }

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 px-4 py-4">
      <span className="text-[17px] text-foreground">{label}</span>
      <span className={`text-scroll min-w-0 text-right font-mono text-xs leading-6 ${valueColor}`}>
        {value}
      </span>
      {copyButton}
    </li>
  )
}
