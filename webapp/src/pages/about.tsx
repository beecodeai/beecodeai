import { Check, ChevronRight, Copy, Download, Loader2 } from 'lucide-react'
import { type ReactNode, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { useActionSheetStore } from '@/components/attachment-preview/action-sheet-store'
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
import { deploymentDisplayName } from '@/constants/env'
import { useClipboard } from '@/hooks/use-clipboard'
import { buildId } from '@/lib/build-id'
import { errorText } from '@/lib/sdk'
import { getServerUrl } from '@/services/agent-client'
import { controlPlane, type UpdateStatus } from '@/services/control-plane'
import { hasLocalRuntime } from '@/services/local-runtime'
import { isTauri } from '@/utils/platform'

export function AboutPage() {
  const { serverBuild } = useAppRuntime()
  const showUpdate = isTauri() && !hasLocalRuntime()
  const [update, setUpdate] = useState<UpdateStatus | null>(null)
  const [updateError, setUpdateError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)
  const [availableVersion, setAvailableVersion] = useState<string | null>(null)
  const [downloadedVersion, setDownloadedVersion] = useState<string | null>(null)
  const [checked, setChecked] = useState(false)
  const [installOpen, setInstallOpen] = useState(false)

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

  const serverText =
    serverBuild.state === 'loading'
      ? '正在读取…'
      : serverBuild.state === 'unavailable'
        ? '不可用'
        : (serverBuild.buildId ?? '开发构建')

  const downloadBase = (getServerUrl() ?? '').replace(/\/+$/, '')
  const artifactBuildId = serverBuild.state === 'ready' ? serverBuild.buildId : undefined
  // 磁盘路径是 ASCII 逻辑名；下载通道的文件名用中文并带 buildId（与 Server 的 Content-Disposition 同口径）。
  const apkFilename = artifactBuildId ? `艺爪编程-正式版-${artifactBuildId}.apk` : undefined
  const setupFilename = artifactBuildId ? `艺爪编程安装程序-${artifactBuildId}.exe` : undefined
  const apkUrl = artifactBuildId
    ? `${downloadBase}/dl/${artifactBuildId}/beecodeai-app-android.apk`
    : null
  const setupExeUrl = artifactBuildId
    ? `${downloadBase}/dl/${artifactBuildId}/beecodeai-setup-windows-x64.exe`
    : null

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

  return (
    <PageLayout className="bg-muted/30">
      <PageHeader title="关于·下载" backButton="/home?tab=profile" backButtonReplace />
      <div
        className="flex-1 overflow-auto space-y-4 px-4 py-4"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <div className="flex flex-col items-center pb-2 pt-6">
          <img src="/favicon.svg" alt="" className="h-[76px] w-[76px] rounded-[17px] shadow-sm" />
          <p className="mt-3.5 text-xl font-bold text-foreground">
            {hasLocalRuntime()
              ? '艺爪编程主机'
              : deploymentDisplayName(
                  serverBuild.state === 'ready' ? (serverBuild.deployment ?? null) : null,
                )}
          </p>
          <p className="mt-1.5 text-sm text-muted-foreground">指挥你的 AI 编程团队</p>
        </div>

        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <BuildRow label="客户端" value={buildId ?? '开发构建'} copyValue={buildId} />
          <BuildRow
            label="服务器"
            value={serverText}
            copyValue={serverBuild.state === 'ready' ? serverBuild.buildId : undefined}
            state={serverBuild.state === 'ready' ? 'neutral' : serverBuild.state}
          />
        </ul>

        {showUpdate ? (
          <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
            <li className="flex items-start justify-between gap-4 px-4 py-4">
              <span className="min-w-0">
                <span className="block text-[17px] text-foreground">客户端更新</span>
                <span className="mt-0.5 block text-sm leading-5 text-muted-foreground">
                  {updateDescription}
                </span>
              </span>
              <span className="shrink-0 pt-0.5">{updateAction}</span>
            </li>
          </ul>
        ) : null}

        <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
          <li>
            <Link to="/diagnostics" className="flex items-center justify-between gap-4 px-4 py-4">
              <span className="text-[17px] text-foreground">诊断日志</span>
              <ChevronRight size={18} className="shrink-0 text-muted-foreground" />
            </Link>
          </li>
        </ul>

        {/* 主机版没有制品目录，/dl/* 必然 404；下载入口等安装包任务落地后再按真实地址恢复。 */}
        {!hasLocalRuntime() && (
          <div className="space-y-2">
            <h2 className="px-1 text-sm text-muted-foreground">下载</h2>
            {apkUrl && setupExeUrl && apkFilename && setupFilename ? (
              <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
                <DownloadRow
                  label="安卓 App"
                  sublabel="艺爪编程-正式版.apk"
                  url={apkUrl}
                  filename={apkFilename}
                />
                <DownloadRow
                  label="Windows 安装程序"
                  sublabel="艺爪编程安装程序.exe"
                  url={setupExeUrl}
                  filename={setupFilename}
                />
              </ul>
            ) : (
              <p className="rounded-lg bg-background px-4 py-3 text-sm text-muted-foreground">
                暂无可下载的安装包
              </p>
            )}
          </div>
        )}
      </div>
      <Dialog open={installOpen} onOpenChange={setInstallOpen}>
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
    </PageLayout>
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

/**
 * 下载入口行：整行可点，弹出操作面板（下载 / 复制链接），下载仍走 App 统一下载通道。
 * `sublabel` 是界面上的文件名说明，`filename` 是交给下载通道的实际文件名（含 buildId）。
 */
function DownloadRow({
  label,
  sublabel,
  url,
  filename,
}: {
  label: string
  sublabel: string
  url: string
  filename: string
}) {
  const requestActionSheet = useActionSheetStore((state) => state.request)
  return (
    <li>
      <button
        type="button"
        className="flex w-full items-center gap-3 px-4 py-3.5 text-left active:bg-muted/50"
        onClick={() =>
          requestActionSheet({
            kind: 'link',
            href: url,
            label,
            filename,
            actions: ['download', 'copy-link'],
          })
        }
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[17px] text-foreground">{label}</span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">{sublabel}</span>
        </span>
        <span
          aria-hidden
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary"
        >
          <Download size={16} />
        </span>
      </button>
    </li>
  )
}
