import { Capacitor, SystemBars, SystemBarType } from '@capacitor/core'
import { ScreenOrientation } from '@capacitor/screen-orientation'
import { createPlayer, features } from '@videojs/react'
import { Audio, audioFeatures, NeutralAudioSkin } from '@videojs/react/audio'
import { I18nProvider } from '@videojs/react/i18n'
import { NeutralVideoSkin, Video, videoFeatures } from '@videojs/react/video'
import { Minimize2 } from 'lucide-react'
import { type SyntheticEvent, useEffect, useLayoutEffect, useRef, useState } from 'react'
import '@videojs/react/audio/neutral-skin.css'
import '@videojs/react/i18n/locales/zh-CN/register'
import '@videojs/react/video/neutral-skin.css'

/*
 * 任务详情页的媒体预览：只用官方打包 Neutral 皮肤，不再自写控制条。
 *
 * 按「减少功能、保证高质量实现」（负责人 #227133 / 提案 v13.1）裁掉平台做不好的能力：
 * - fullscreen / pip：Capacitor Android WebView 会立刻取消全屏请求
 *   （BridgeWebChromeClient.onShowCustomView 直接回调 onCustomViewHidden），按钮点了没反应；
 * - volume：本地单文件 + 手机硬件音量键，且 iOS WKWebView 里音量滑轨拖不动；
 * - remotePlayback（投屏）：本地文件没有可用投屏目标，按钮会以 data-availability="unavailable"
 *   常驻在齿轮旁、可看不可用。
 *
 * 视频 ±10 由皮肤自带双击手势承担；音频皮肤自带可见 ±10。
 */
const VideoPlayer = createPlayer({
  features: videoFeatures.filter(
    (feature) =>
      feature !== features.fullscreen &&
      feature !== features.pip &&
      feature !== features.volume &&
      feature !== features.remotePlayback,
  ),
}).Player

const AudioPlayer = createPlayer({
  features: audioFeatures.filter((feature) => feature !== features.volume),
}).Player

/** metadata 就绪前的安全宽高比，保证播放器盒子不塌陷、不跳动。 */
const DEFAULT_ASPECT_RATIO = 16 / 9

/** 横屏视频进预览时临时锁横屏；退出/离开预览恢复竖屏。App 其余部分始终竖屏。 */
function lockOrientation(orientation: 'landscape' | 'portrait') {
  if (!Capacitor.isNativePlatform()) return
  void ScreenOrientation.lock({ orientation }).catch(() => undefined)
}

interface MediaPreviewContentProps {
  mediaUrl: string
  mediaType: string
  /** 是否处于预览内的横屏沉浸（隐藏工具栏与评论条、铺满视口）。 */
  immersive: boolean
  onImmersiveChange: (immersive: boolean) => void
  /** 退出全屏时关闭预览，恢复竖屏。 */
  onClose: () => void
}

/** 横屏沉浸时唯一的退出入口：工具栏此时被隐藏，必须留一个可见按钮。 */
function ImmersiveExitButton({ onExit }: { onExit: () => void }) {
  return (
    <button
      type="button"
      onClick={onExit}
      className="absolute z-20 flex items-center gap-1.5 rounded-full bg-black/55 px-4 py-2 text-[13px] font-semibold text-white shadow-lg ring-1 ring-white/25 backdrop-blur-sm transition-transform active:scale-95"
      style={{
        top: 'calc(10px + var(--safe-area-top))',
        right: 'calc(10px + var(--safe-area-right))',
      }}
    >
      <Minimize2 size={18} />
      退出全屏
    </button>
  )
}

function VideoMediaPreview({
  mediaUrl,
  immersive,
  onImmersiveChange,
  onClose,
}: Omit<MediaPreviewContentProps, 'mediaType'>) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [aspectRatio, setAspectRatio] = useState(DEFAULT_ASPECT_RATIO)
  const [box, setBox] = useState<{ width: number; height: number } | null>(null)

  // 由媒体事件拿真实宽高比：metadata 就绪前用 16:9 安全默认，避免盒子塌陷或跳动。
  // 宽 > 高的视频在预览内进入横屏沉浸；竖屏视频保持竖屏面板。
  const handleLoadedMetadata = (event: SyntheticEvent<HTMLVideoElement>) => {
    const { videoWidth, videoHeight } = event.currentTarget
    if (!videoWidth || !videoHeight) return
    setAspectRatio(videoWidth / videoHeight)
    onImmersiveChange(videoWidth > videoHeight)
  }

  // 盒子按视频宽高比在可用区域内等比收口：控制条落在视频下缘，且不溢出面板。
  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    const measure = () => {
      const availableWidth = container.clientWidth
      const availableHeight = container.clientHeight
      if (!availableWidth || !availableHeight) return
      let width = availableWidth
      let height = availableWidth / aspectRatio
      if (height > availableHeight) {
        height = availableHeight
        width = availableHeight * aspectRatio
      }
      setBox({ width: Math.round(width), height: Math.round(height) })
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [aspectRatio])

  return (
    <div
      ref={containerRef}
      className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-black"
    >
      {box && (
        <div className="relative" style={{ width: box.width, height: box.height }}>
          <VideoPlayer>
            <NeutralVideoSkin>
              <Video
                src={mediaUrl}
                playsInline
                preload="metadata"
                onLoadedMetadata={handleLoadedMetadata}
              />
            </NeutralVideoSkin>
          </VideoPlayer>
        </div>
      )}
      {immersive && <ImmersiveExitButton onExit={onClose} />}
    </div>
  )
}

function AudioMediaPreview({ mediaUrl }: { mediaUrl: string }) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center bg-background px-4">
      <div className="w-full">
        <AudioPlayer>
          <NeutralAudioSkin>
            <Audio src={mediaUrl} preload="metadata" />
          </NeutralAudioSkin>
        </AudioPlayer>
      </div>
    </div>
  )
}

/**
 * 附件媒体（视频/音频）预览内容。由调用方经 React.lazy 懒加载，
 * Video.js 运行时不会进入主包。
 */
export default function MediaPreviewContent({
  mediaUrl,
  mediaType,
  immersive,
  onImmersiveChange,
  onClose,
}: MediaPreviewContentProps) {
  // 横屏沉浸时隐藏状态栏；body 上的 data-preview-immersive 让任务详情的评论条一起隐藏。
  // 退出或卸载时恢复竖屏、恢复状态栏、去掉标记。
  useEffect(() => {
    if (!immersive) return
    document.body.dataset.previewImmersive = ''
    lockOrientation('landscape')
    if (Capacitor.isNativePlatform()) {
      void SystemBars.hide({ bar: SystemBarType.StatusBar }).catch(() => undefined)
    }
    return () => {
      delete document.body.dataset.previewImmersive
      lockOrientation('portrait')
      if (Capacitor.isNativePlatform()) {
        void SystemBars.show({ bar: SystemBarType.StatusBar }).catch(() => undefined)
      }
    }
  }, [immersive])

  // 播放器文案固定中文：导入 zh-CN 语言包把它注册进 @videojs 自己的 i18n registry，
  // 再用 I18nProvider 作用于整个播放器（aria-label / tooltip / 设置菜单都走它）。
  // registry 以 Symbol.for('@videojs/i18n-registry') 挂在 globalThis，只被 @videojs 组件读取，
  // 不影响 App 其它文案；这里显式传 locale，避免依赖 <html lang> 的被动探测。
  return (
    <I18nProvider locale="zh-CN">
      {mediaType.startsWith('audio/') ? (
        <AudioMediaPreview mediaUrl={mediaUrl} />
      ) : (
        <VideoMediaPreview
          mediaUrl={mediaUrl}
          immersive={immersive}
          onImmersiveChange={onImmersiveChange}
          onClose={onClose}
        />
      )}
    </I18nProvider>
  )
}
