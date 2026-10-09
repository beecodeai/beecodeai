import { Capacitor, SystemBars, SystemBarType } from '@capacitor/core'
import { Container, Controls, Gesture } from '@videojs/react'
import { Audio, AudioPlayer } from '@videojs/react/audio'
import { Video, VideoPlayer } from '@videojs/react/video'
import { Download, FileWarning, Minimize2 } from 'lucide-react'
import { type RefObject, useEffect, useRef, useState } from 'react'
import { cn } from '@/lib/utils'
import { MediaControls } from './media-controls'
import { isLandscapeVideo } from './media-orientation'

interface MediaPreviewContentProps {
  mediaUrl: string
  mediaType: string
  /** 是否处于预览内的全屏（隐藏工具栏、播放器铺满）。 */
  immersive: boolean
  onImmersiveChange: (immersive: boolean) => void
  /** 播放失败时下载原文件，复用附件的下载能力。 */
  onDownload?: () => void
}

/*
 * 旋转全屏时用户逆时针转手机观看：竖屏的 top（刘海）落在用户左侧、
 * bottom（home indicator）落在用户右侧，所以顶部安全区补左边、底部补右边。
 * 非旋转时按竖屏常规方向补。
 */
const ROTATED_CONTROLS_PADDING = {
  paddingLeft: 'calc(12px + var(--safe-area-top))',
  paddingRight: 'calc(12px + var(--safe-area-bottom))',
  paddingBottom: '12px',
}
const NORMAL_CONTROLS_PADDING = {
  paddingLeft: '16px',
  paddingRight: '16px',
  paddingBottom: 'calc(12px + var(--safe-area-bottom))',
}

function ExitFullscreenButton({ rotated, onExit }: { rotated: boolean; onExit: () => void }) {
  return (
    <button
      type="button"
      onClick={onExit}
      className="absolute z-20 flex items-center gap-1.5 rounded-full bg-black/55 px-4 py-2 text-[13px] font-semibold text-white shadow-lg ring-1 ring-white/25 backdrop-blur-sm transition-transform active:scale-95"
      style={
        rotated
          ? { top: '10px', right: 'calc(10px + var(--safe-area-bottom))' }
          : {
              top: 'calc(10px + var(--safe-area-top))',
              right: 'calc(10px + var(--safe-area-right))',
            }
      }
    >
      <Minimize2 size={18} />
      退出全屏
    </button>
  )
}

function BufferingIndicator({ tone, className }: { tone: 'dark' | 'light'; className?: string }) {
  return (
    <div
      className={cn(
        'pointer-events-none absolute z-10 flex items-center justify-center',
        className ?? 'inset-0',
      )}
    >
      <div
        role="status"
        aria-label="缓冲中"
        className={cn(
          'size-10 animate-spin rounded-full border-2',
          tone === 'dark'
            ? 'border-white/25 border-t-white'
            : 'border-foreground/15 border-t-foreground',
        )}
      />
    </div>
  )
}

function MediaFailed({ tone, onDownload }: { tone: 'dark' | 'light'; onDownload?: () => void }) {
  const dark = tone === 'dark'
  return (
    <div
      className={cn(
        'absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 px-6 text-center',
        dark ? 'bg-black/85 text-white' : 'bg-background text-foreground',
      )}
    >
      <FileWarning className="size-8 text-destructive" aria-hidden="true" />
      <p className="font-medium">{dark ? '视频无法播放' : '音频无法播放'}</p>
      <p className={cn('text-sm', dark ? 'text-white/70' : 'text-muted-foreground')}>
        可能是编码不受支持，可下载后用其他播放器打开
      </p>
      {onDownload && (
        <button
          type="button"
          onClick={onDownload}
          className={cn(
            'flex h-11 items-center gap-1.5 rounded-lg px-4 text-sm font-medium transition-colors',
            dark
              ? 'bg-white/15 text-white active:bg-white/25'
              : 'bg-muted text-foreground active:bg-muted/70',
          )}
        >
          <Download size={16} />
          下载文件
        </button>
      )}
    </div>
  )
}

/** 监听媒体元素的缓冲与失败事件；失败优先。 */
function useMediaState(mediaRef: RefObject<HTMLMediaElement | null>, mediaUrl: string) {
  const [buffering, setBuffering] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const element = mediaRef.current
    if (!element) return
    setFailed(Boolean(element.error))
    setBuffering(false)
    const stopBuffering = () => setBuffering(false)
    const onWaiting = () => setBuffering(true)
    const onError = () => {
      setFailed(true)
      setBuffering(false)
    }
    element.addEventListener('waiting', onWaiting)
    element.addEventListener('playing', stopBuffering)
    element.addEventListener('seeked', stopBuffering)
    element.addEventListener('canplay', stopBuffering)
    element.addEventListener('loadeddata', stopBuffering)
    element.addEventListener('error', onError)
    return () => {
      element.removeEventListener('waiting', onWaiting)
      element.removeEventListener('playing', stopBuffering)
      element.removeEventListener('seeked', stopBuffering)
      element.removeEventListener('canplay', stopBuffering)
      element.removeEventListener('loadeddata', stopBuffering)
      element.removeEventListener('error', onError)
    }
  }, [mediaRef, mediaUrl])

  return { buffering, failed }
}

function VideoMediaPreview({
  mediaUrl,
  immersive,
  onImmersiveChange,
  onDownload,
}: Omit<MediaPreviewContentProps, 'mediaType'>) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const [isLandscape, setIsLandscape] = useState(false)
  const { buffering, failed } = useMediaState(videoRef, mediaUrl)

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
        <Container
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
          <Gesture type="tap" action="togglePaused" region="center" />
          <Gesture type="doubletap" action="seekStep" region="left" />
          <Gesture type="doubletap" action="seekStep" region="right" />
          {buffering && !failed && <BufferingIndicator tone="dark" />}
          {failed && <MediaFailed tone="dark" onDownload={onDownload} />}
          {!failed && (
            <Controls.Root visibility="always">
              <Controls.Content
                className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/90 to-transparent pt-6"
                style={rotated ? ROTATED_CONTROLS_PADDING : NORMAL_CONTROLS_PADDING}
              >
                <MediaControls
                  tone="dark"
                  immersive={immersive}
                  onToggleImmersive={() => onImmersiveChange(!immersive)}
                  showFullscreen
                />
              </Controls.Content>
            </Controls.Root>
          )}
          {immersive && (
            <ExitFullscreenButton rotated={rotated} onExit={() => onImmersiveChange(false)} />
          )}
        </Container>
      </VideoPlayer>
    </div>
  )
}

function AudioMediaPreview({
  mediaUrl,
  onDownload,
}: {
  mediaUrl: string
  onDownload?: () => void
}) {
  const audioRef = useRef<HTMLAudioElement>(null)
  const { buffering, failed } = useMediaState(audioRef, mediaUrl)

  return (
    <div className="relative flex min-h-0 flex-1 bg-background">
      <AudioPlayer>
        <Container className="relative h-full w-full">
          {/* biome-ignore lint/a11y/useMediaCaption: 用户上传的媒体没有字幕轨 */}
          <Audio ref={audioRef} src={mediaUrl} preload="metadata" />
          {buffering && !failed && (
            <BufferingIndicator tone="light" className="inset-x-0 top-[28%]" />
          )}
          {failed && <MediaFailed tone="light" onDownload={onDownload} />}
          {!failed && (
            <Controls.Root visibility="always">
              <Controls.Content className="absolute inset-x-6 top-1/2 -translate-y-1/2">
                <MediaControls tone="light" />
              </Controls.Content>
            </Controls.Root>
          )}
        </Container>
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
  onDownload,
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
    return <AudioMediaPreview mediaUrl={mediaUrl} onDownload={onDownload} />
  }
  return (
    <VideoMediaPreview
      mediaUrl={mediaUrl}
      immersive={immersive}
      onImmersiveChange={onImmersiveChange}
      onDownload={onDownload}
    />
  )
}
