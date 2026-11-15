import { ChevronRight } from 'lucide-react'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { DownloadRow } from '@/components/download-row'
import { getServerUrl } from '@/services/agent-client'
import { hasLocalRuntime } from '@/services/local-runtime'

/** 没有可下载的安装包时，点击这一行给出的说明。 */
function emptyHint(state: 'loading' | 'unavailable' | 'ready'): string {
  if (state === 'loading') return '正在获取安装包信息。'
  // ready 但拿不到 buildId：服务器部署/构建没有提供版本信息，用户自己修不了。
  if (state === 'ready') return '服务器配置问题，暂时无法提供安装包。'
  return '安装包由服务器提供，连接服务器后即可下载。'
}

/**
 * 帮助中心的下载区：安装包由当前连接的服务器提供。
 *
 * - 有 buildId：显示与服务器同版本的「安卓 App / Windows 安装程序」两项。
 * - 没有（没连服务器、还在探测、服务器没提供版本信息）：显示一行「下载安装包」，
 *   点一下用 Toast 说明原因，不显示没有动作的空话。
 * - 主机版（内置服务器）不渲染。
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
      <button
        type="button"
        onClick={() => toast(emptyHint(serverBuild.state))}
        className="flex w-full items-center gap-3 rounded-lg bg-background px-4 py-3.5 text-left active:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] focus-visible:ring-inset"
      >
        <span className="min-w-0 flex-1">
          <span className="block text-[17px] text-foreground">下载安装包</span>
          <span className="mt-0.5 block truncate text-xs text-muted-foreground">
            暂无可下载的安装包
          </span>
        </span>
        <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
      </button>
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
