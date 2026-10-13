import { createPlayer, features } from '@videojs/react'
import { Audio, audioFeatures, NeutralAudioSkin } from '@videojs/react/audio'
import { I18nProvider } from '@videojs/react/i18n'
import { NeutralVideoSkin, Video, videoFeatures } from '@videojs/react/video'
import { type SyntheticEvent, useLayoutEffect, useRef, useState } from 'react'
import { coverSeekSeconds } from './media-cover'
import '@videojs/react/audio/neutral-skin.css'
import '@videojs/react/i18n/locales/zh-CN/register'
import '@videojs/react/video/neutral-skin.css'
import './media-preview.css'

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
 *
 * 预览始终是普通浮层：不自动进沉浸/横屏，工具栏与评论条保持可见（负责人 #228027）。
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

interface MediaPreviewContentProps {
  mediaUrl: string
  mediaType: string
}

function VideoMediaPreview({ mediaUrl }: { mediaUrl: string }) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [aspectRatio, setAspectRatio] = useState(DEFAULT_ASPECT_RATIO)
  const [box, setBox] = useState<{ width: number; height: number } | null>(null)

  // 由媒体事件拿真实宽高比：metadata 就绪前用 16:9 安全默认，避免盒子塌陷或跳动。
  // 同时定位一次进度，让系统绘制首帧作为封面（见 media-cover.ts）。
  const handleLoadedMetadata = (event: SyntheticEvent<HTMLVideoElement>) => {
    const video = event.currentTarget
    const { videoWidth, videoHeight } = video
    if (videoWidth && videoHeight) setAspectRatio(videoWidth / videoHeight)
    // 只在初始态做一次：用户已经播放或拖动过进度就不再干预。
    if (video.currentTime > 0) return
    const coverSeconds = coverSeekSeconds(video.duration)
    if (coverSeconds === null) return
    try {
      video.currentTime = coverSeconds
    } catch {
      // 定位失败不影响播放：播放器保持默认表现。
    }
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
export default function MediaPreviewContent({ mediaUrl, mediaType }: MediaPreviewContentProps) {
  // 播放器文案固定中文：导入 zh-CN 语言包把它注册进 @videojs 自己的 i18n registry，
  // 再用 I18nProvider 作用于整个播放器（aria-label / tooltip / 设置菜单都走它）。
  // registry 以 Symbol.for('@videojs/i18n-registry') 挂在 globalThis，只被 @videojs 组件读取，
  // 不影响 App 其它文案；这里显式传 locale，避免依赖 <html lang> 的被动探测。
  return (
    <I18nProvider locale="zh-CN">
      {mediaType.startsWith('audio/') ? (
        <AudioMediaPreview mediaUrl={mediaUrl} />
      ) : (
        <VideoMediaPreview mediaUrl={mediaUrl} />
      )}
    </I18nProvider>
  )
}
