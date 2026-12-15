import { ChevronRight } from 'lucide-react'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { DownloadRow } from '@/components/download-row'
import { useLocalRuntimeStatus } from '@/hooks/use-local-runtime'
import { getServerUrl } from '@/services/agent-client'
import { hasLocalRuntime, resolveLocalServerUrl } from '@/services/local-runtime'

type EmptyState = 'loading' | 'unavailable' | 'ready'

/** 没有可下载的安装包时，点击这一行给出的说明。 */
function emptyHint(
  state: EmptyState,
  options: { hostServerMode: boolean; localReadFailed: boolean },
): string {
  if (state === 'loading') return '正在获取安装包信息。'
  // 本机状态读失败：让用户去本机页重试，不要静默空白。
  if (options.localReadFailed) return '读取本机状态失败，请到本机页重试。'
  // ready 但拿不到 buildId：服务器部署/构建没有提供版本信息，用户自己修不了。
  if (state === 'ready') return '服务器配置问题，暂时无法提供安装包。'
  // 主机版内置服务器的地址就是本机；服务没起来时不用让用户去「连接服务器」。
  if (options.hostServerMode) return '启动本机服务后即可下载安装包。'
  return '安装包由服务器提供，连接服务器后即可下载。'
}

function trimTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '')
}

/**
 * 帮助中心的下载区：安装包由当前连接的服务器提供。
 *
 * - 标准客户端/Web：用当前服务器地址。
 * - 主机版内置服务器：用本机上报的可达地址（回环地址复制给别人打不开）。
 * - 主机版接入模式：App 只跑接入器、不连远程服务器，不显示下载区。
 * - 有 buildId：显示与服务器同版本的「安卓 App / Windows 安装程序」两项。
 * - 没有（没连服务器、还在探测、服务器没提供版本信息）：显示一行「下载安装包」，
 *   点一下用 Toast 说明原因，不显示没有动作的空话。
 */
export function DownloadCard() {
  const { serverBuild } = useAppRuntime()
  const local = hasLocalRuntime()
  const { status: localStatus, error: localError } = useLocalRuntimeStatus(local)
  const localReadFailed = local && localError !== null
  // 主机版要先知道是内置服务器还是接入模式；接入模式不显示下载区，读状态期间也不闪一下。
  if (local && localStatus === null && !localReadFailed) return null
  if (localStatus?.mode === 'daemon') return null

  const hostServerMode = localStatus?.mode === 'server'
  const localBase =
    localStatus?.server.state === 'running'
      ? (localStatus.server.addresses[0]?.url ?? resolveLocalServerUrl(localStatus.server))
      : null
  const base = localReadFailed
    ? ''
    : trimTrailingSlash((hostServerMode ? localBase : getServerUrl()) ?? '')
  const buildId = serverBuild.state === 'ready' ? serverBuild.buildId : undefined
  const state: EmptyState = localReadFailed ? 'unavailable' : serverBuild.state

  const filenames = buildId
    ? {
        apk: `艺爪编程-正式版-${buildId}.apk`,
        setup: `艺爪编程安装程序-${buildId}.zip`,
      }
    : null

  if (!buildId || !base || !filenames) {
    return (
      <button
        type="button"
        onClick={() => toast(emptyHint(state, { hostServerMode, localReadFailed }))}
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
        sublabel="艺爪编程安装程序.zip（解压后安装）"
        url={`${base}/dl/${buildId}/beecodeai-setup-windows-x64.zip`}
        filename={filenames.setup}
      />
    </ul>
  )
}
