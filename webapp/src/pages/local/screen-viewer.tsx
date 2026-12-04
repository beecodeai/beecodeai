import { Globe, Loader2, Monitor } from 'lucide-react'
import { type CSSProperties, useCallback, useEffect, useRef, useState } from 'react'
import { AttachmentPreviewToolbar } from '@/components/attachment-preview/attachment-preview-toolbar'
import { Button } from '@/components/ui'
import {
  type LocalViewerSource,
  type LocalViewerStatus,
  localRuntime,
} from '@/services/local-runtime'
import { browserInfo, screenInfo } from './shared'

type ViewerPhase = 'loading' | 'live' | 'empty' | 'error'

/** 空态兜底：状态说「有画面」但 startViewer 没给流时，至少说清这里什么时候会有画面。 */
const FALLBACK_HINT: Record<LocalViewerSource, string> = {
  screen: '智能体开始操作后，这里会显示画面。',
  browser: '智能体打开网页后，这里会显示画面。',
}

/**
 * 全屏画面查看器：虚拟屏幕和浏览器共用。
 *
 * 打开时先读一次状态再向 App 要流：页面上的旧状态可能把已关掉的屏说成开着，
 * 反过来也一样；空态的原因以这次读到的状态为准。startViewer 只读，没画面就返回 null，
 * 不会顺手开屏或启动浏览器。
 */
export function ScreenViewer({
  source,
  onClose,
}: {
  source: LocalViewerSource
  onClose: () => void
}) {
  const title = source === 'screen' ? '虚拟屏幕' : '浏览器'
  const [phase, setPhase] = useState<ViewerPhase>('loading')
  const [streamUrl, setStreamUrl] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [playing, setPlaying] = useState(false)
  /** 每次打开 / 重试 +1：晚到的结果不能覆盖新一轮。 */
  const runIdRef = useRef(0)
  /** 是否已经要到流（或正在要）；收尾只在真的开过时调 stopViewer。 */
  const startedRef = useRef(false)

  const stop = useCallback(() => {
    if (!startedRef.current) return
    startedRef.current = false
    void localRuntime.stopViewer(source).catch(() => undefined)
  }, [source])

  const load = useCallback(async () => {
    const runId = ++runIdRef.current
    setPhase('loading')
    setStreamUrl(null)
    setPlaying(false)
    setReason('')
    // 重试时先收掉上一条流，避免两条流叠着抢编码器。
    stop()

    let status: LocalViewerStatus | null = null
    try {
      status = await localRuntime.viewerStatus()
    } catch {
      // 状态读不到就直接问 startViewer：它返回 null 才算没画面。
    }
    if (runId !== runIdRef.current) return

    // 状态读不到时不冒充「设备没连上」：按已连接给通用空态，由 startViewer 定论。
    const deviceState = status?.deviceState ?? 'connected'
    const text =
      source === 'screen'
        ? screenInfo(status?.screenState ?? 'off', deviceState)
        : browserInfo(status?.browserState ?? 'idle')
    const available =
      status === null ||
      (source === 'screen'
        ? status.screenState === 'on' && status.deviceState === 'connected'
        : status.browserState === 'running')
    if (!available) {
      setReason(text.hint || FALLBACK_HINT[source])
      setPhase('empty')
      return
    }

    let url: string | null = null
    try {
      url = await localRuntime.startViewer(source)
    } catch {
      if (runId === runIdRef.current) setPhase('error')
      return
    }
    if (runId !== runIdRef.current) {
      if (url) void localRuntime.stopViewer(source).catch(() => undefined)
      return
    }
    if (!url) {
      setReason(text.hint || FALLBACK_HINT[source])
      setPhase('empty')
      return
    }
    startedRef.current = true
    setStreamUrl(url)
    setPhase('live')
  }, [source, stop])

  /** 流断了先看源还在不在：源关了回空态（不是错误），源还在才给错误和重试。 */
  const recheck = useCallback(async () => {
    const runId = runIdRef.current
    let status: LocalViewerStatus | null = null
    try {
      status = await localRuntime.viewerStatus()
    } catch {
      // 读不到状态：按源还在处理，给错误态和重试。
    }
    if (runId !== runIdRef.current) return
    const available =
      status === null ||
      (source === 'screen'
        ? status.screenState === 'on' && status.deviceState === 'connected'
        : status.browserState === 'running')
    stop()
    setStreamUrl(null)
    setPlaying(false)
    if (!available) {
      const deviceState = status?.deviceState ?? 'connected'
      const text =
        source === 'screen'
          ? screenInfo(status?.screenState ?? 'off', deviceState)
          : browserInfo(status?.browserState ?? 'idle')
      setReason(text.hint || FALLBACK_HINT[source])
      setPhase('empty')
      return
    }
    setPhase('error')
  }, [source, stop])

  useEffect(() => {
    void load()
    return () => {
      runIdRef.current += 1
      stop()
    }
  }, [load, stop])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      runIdRef.current += 1
      stop()
      onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [stop, onClose])

  const close = useCallback(() => {
    runIdRef.current += 1
    stop()
    onClose()
  }, [stop, onClose])

  const Icon = source === 'screen' ? Monitor : Globe
  const loading = (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-white/80">
      <Loader2 className="size-6 animate-spin" />
      <p className="text-[15px] leading-6">正在连接画面</p>
    </div>
  )

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="fixed inset-0 z-50 flex min-h-0 flex-col overflow-hidden bg-black text-white"
      style={{ '--preview-safe-top': 'var(--safe-area-top)' } as CSSProperties}
    >
      <AttachmentPreviewToolbar title={title} tone="dark" onClose={close} />
      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {phase === 'live' && streamUrl ? (
          <>
            <video
              className="h-full w-full object-contain"
              src={streamUrl}
              autoPlay
              muted
              playsInline
              onPlaying={() => setPlaying(true)}
              onEnded={() => {
                if (playing) void recheck()
              }}
              onStalled={() => {
                // 首帧还没到时也会 stall；只有已经播过才算真的断流。
                if (playing) void recheck()
              }}
              onError={() => void recheck()}
            />
            {playing ? null : loading}
          </>
        ) : phase === 'loading' ? (
          loading
        ) : phase === 'error' ? (
          <div className="flex w-full max-w-[280px] flex-col items-center gap-3 px-6 text-center">
            <Icon className="size-8 text-white/50" />
            <p className="text-[17px] leading-6 font-medium">画面没有连上</p>
            <Button
              variant="secondary"
              className="bg-white/15 text-white hover:bg-white/25"
              onClick={() => void load()}
            >
              重试
            </Button>
          </div>
        ) : (
          <div className="flex flex-col items-center gap-2 px-8 text-center">
            <Icon className="size-8 text-white/40" />
            <p className="text-[17px] leading-6 font-medium">现在没有画面</p>
            <p className="text-[15px] leading-6 text-white/60">{reason}</p>
          </div>
        )}
      </div>
    </div>
  )
}
