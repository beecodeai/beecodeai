import { Capacitor, SystemBars, SystemBarType } from '@capacitor/core'
import { Controls, Gesture } from '@videojs/react'
import { Audio, AudioPlayer } from '@videojs/react/audio'
import { Video, VideoPlayer } from '@videojs/react/video'
import { Minimize2 } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { MediaControls } from './media-controls'
import { isLandscapeVideo } from './media-orientation'

interface MediaPreviewContentProps {
  mediaUrl: string
  mediaType: string
  /** 是否处于预览内的全屏（隐藏工具栏、播放器铺满）。 */
  immersive: boolean
  onImmersiveChange: (immersive: boolean) => void
}

function ExitFullscreenButton({ onExit }: { onExit: () => void }) {
  return (
    <button
      type="button"
      onClick={onExit}
      className="absolute z-10 flex items-center gap-1.5 rounded-full bg-black/55 px-4 py-2 text-[13px] font-semibold text-white shadow-lg ring-1 ring-white/25 backdrop-blur-sm transition-transform active:scale-95"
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
}: Omit<MediaPreviewContentProps, 'mediaType'>) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [isLandscape, setIsLandscape] = useState(false)

  useEffect(() => {
    const element = videoRef.current
    if (!element) return
    const readDimensions = () => {
      setIsLandscape(isLandscapeVideo(element.videoWidth, element.videoHeight))
    }
    element.addEventListener('loadedmetadata', readDimensions)
    readDimensions()
    return () => element.removeEventListener('loadedmetadata', readDimensions)
  }, [mediaUrl])

  // 宽 > 高 的视频进全屏时整体旋转 90°；竖向视频保持竖屏。只旋转容器，不动系统方向。
  const rotated = immersive && isLandscape

  return (
    <div className="relative flex min-h-0 flex-1 bg-black">
      <VideoPlayer>
        <div
          className={cn(
            'relative h-full w-full',
            rotated ? 'media-immersive-landscape' : immersive && 'media-immersive',
          )}
        >
          {/* biome-ignore lint/a11y/useMediaCaption: 用户上传的媒体没有字幕轨 */}
          <Video
            ref={videoRef}
            src={mediaUrl}
            playsInline
            preload="metadata"
            className="h-full w-full object-contain"
          />
          <Gesture type="tap" action="togglePaused" pointer="mouse" region="center" />
          <Gesture type="doubletap" action="seekStep" region="left" />
          <Gesture type="doubletap" action="seekStep" region="right" />
          <Controls.Root visibility="always">
            <Controls.Content
              className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent px-4 pt-6"
              style={{ paddingBottom: 'calc(12px + var(--safe-area-bottom))' }}
            >
              <MediaControls
                tone="dark"
                immersive={immersive}
                onToggleImmersive={() => onImmersiveChange(!immersive)}
                showFullscreen
              />
            </Controls.Content>
          </Controls.Root>
          {immersive && <ExitFullscreenButton onExit={() => onImmersiveChange(false)} />}
        </div>
      </VideoPlayer>
    </div>
  )
}

function AudioMediaPreview({ mediaUrl }: { mediaUrl: string }) {
  return (
    <div className="relative flex min-h-0 flex-1 bg-background">
      <AudioPlayer>
        <div className="relative h-full w-full">
          {/* biome-ignore lint/a11y/useMediaCaption: 用户上传的媒体没有字幕轨 */}
          <Audio src={mediaUrl} preload="metadata" />
          <Controls.Root visibility="always">
            <Controls.Content className="absolute inset-x-6 top-1/2 -translate-y-1/2">
              <MediaControls tone="light" />
            </Controls.Content>
          </Controls.Root>
        </div>
      </AudioPlayer>
    </div>
  )
}

/**
 * 附件媒体（视频/音频）预览内容。由调用方经 React.lazy 懒加载，
 * 视频/音频功能的 Video.js 运行时不会进入主包。
 */
export default function MediaPreviewContent({
  mediaUrl,
  mediaType,
  immersive,
  onImmersiveChange,
}: MediaPreviewContentProps) {
  // 任务详情的预览宿在 isolate 内容区里，底部评论条是它的后续兄弟节点，
  // 会盖住应用内全屏（fixed 也逃不出 isolate 栈）。全屏期间用 body 类隐藏评论条，
  // 退出后自动恢复；不移动播放器 DOM，播放不中断。
  useEffect(() => {
    if (!immersive) return
    document.body.classList.add('media-immersive-active')
    const native = Capacitor.isNativePlatform()
    if (native) void SystemBars.hide({ bar: SystemBarType.StatusBar }).catch(() => undefined)
    return () => {
      document.body.classList.remove('media-immersive-active')
      if (native) void SystemBars.show({ bar: SystemBarType.StatusBar }).catch(() => undefined)
    }
  }, [immersive])

  if (mediaType.startsWith('audio/')) {
    return <AudioMediaPreview mediaUrl={mediaUrl} />
  }
  return (
    <VideoMediaPreview
      mediaUrl={mediaUrl}
      immersive={immersive}
      onImmersiveChange={onImmersiveChange}
    />
  )
}
