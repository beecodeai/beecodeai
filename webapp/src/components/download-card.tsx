import { useAppRuntime } from '@/app/app-controller'
import { DownloadRow } from '@/components/download-row'
import { getServerUrl } from '@/services/agent-client'
import { hasLocalRuntime } from '@/services/local-runtime'

/**
 * 复用现有 About 下载逻辑：主机版没有制品目录，不渲染；无 buildId 时显示空包。
 * 当前任务不改下载链路。
 */
export function DownloadCard() {
  const { serverBuild } = useAppRuntime()
  if (hasLocalRuntime()) return null

  const buildId = serverBuild.state === 'ready' ? serverBuild.buildId : undefined
  const base = (getServerUrl() ?? '').replace(/\/+$/, '')
  const filenames = buildId
    ? {
        apk: `艺爪编程-正式版-${buildId}.apk`,
        setup: `艺爪编程安装程序-${buildId}.exe`,
      }
    : null

  if (!buildId || !base || !filenames) {
    return (
      <p className="rounded-lg bg-background px-4 py-3 text-sm text-muted-foreground">
        暂无可下载的安装包
      </p>
    )
  }

  return (
    <ul className="divide-y divide-border overflow-hidden rounded-lg bg-background">
      <DownloadRow
        label="安卓 App"
        sublabel="艺爪编程-正式版.apk"
        url={`${base}/dl/${buildId}/beecodeai-app-android.apk`}
        filename={filenames.apk}
      />
      <DownloadRow
        label="Windows 安装程序"
        sublabel="艺爪编程安装程序.exe"
        url={`${base}/dl/${buildId}/beecodeai-setup-windows-x64.exe`}
        filename={filenames.setup}
      />
    </ul>
  )
}
