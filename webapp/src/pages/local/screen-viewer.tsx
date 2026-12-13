import { Globe, Loader2, Monitor } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { AttachmentPreviewToolbar } from '@/components/attachment-preview/attachment-preview-toolbar'
import { Button } from '@/components/ui'
import { FullscreenSheet } from '@/components/ui/fullscreen-sheet'
import { openLocalStream } from '@/lib/sdk/local-stream'
import {
  type LocalAdbState,
  type LocalViewerSource,
  type LocalViewerStatus,
  localRuntime,
} from '@/services/local-runtime'
import { browserInfo, screenInfo } from './shared'

type ViewerPhase = 'loading' | 'live' | 'empty' | 'error'

/** load() 的结果：live=拿到流；starting=实例正在重建；unavailable=源没开；failed=取流失败。 */
type LoadOutcome = 'live' | 'starting' | 'unavailable' | 'failed'

/** 断流后自动重连的预算：3.4 秒的重建也够用，超了才回到空态/错误态让用户处理。 */
const RECONNECT_ATTEMPTS = 10
const RECONNECT_DELAY_MS = 500
/** 连续几次「源不可用」才认定是关掉了：重建过程中状态会在 idle / starting 之间闪一下。 */
const UNAVAILABLE_STREAK = 2
/** 一条流活过这么久才算「健康」：健康过就清零重连计数，避免正常换尺寸累积成误判。 */
const STREAM_HEALTHY_MS = 10_000
/**
 * 允许连续几次「刚拿到就结束」：计数在 recheck 里先加一、再和它比大小，
 * 所以第 MAX_STREAM_ENDS + 1 次（第 5 次）才进错误态；中间只要有一条流活过
 * STREAM_HEALTHY_MS，计数就清零。真实断流靠服务端关流判断，不用播放进度去猜。
 */
const MAX_STREAM_ENDS = 4

/** 空态兜底：状态说「有画面」但 startViewer 没给流时，至少说清这里什么时候会有画面。 */
const FALLBACK_HINT: Record<LocalViewerSource, string> = {
  screen: '智能体开始操作后，这里会显示画面。',
  browser: '智能体打开网页后，这里会显示画面。',
}

/** fMP4 里是 H.264 High；WebView 的 MSE 需要能对上的 codec 串，逐个试。 */
const CODECS = [
  'video/mp4; codecs="avc1.640032"',
  'video/mp4; codecs="avc1.4D401F"',
  'video/mp4; codecs="avc1.42E01E"',
]

type Bytes = Uint8Array<ArrayBuffer>

function concatBytes(left: Bytes, right: Bytes): Bytes {
  const merged = new Uint8Array(new ArrayBuffer(left.length + right.length))
  merged.set(left)
  merged.set(right, left.length)
  return merged
}

function boxType(bytes: Bytes): string {
  return String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!)
}

/**
 * 把 fMP4 流喂给 MediaSource：Chrome 不播「chunked、无长度的 fMP4 直链」，
 * 用 MSE 按 box 追加 init（ftyp+moov）和每个 moof+mdat 分片。
 */
function attachFmp4(
  video: HTMLVideoElement,
  url: string,
  signal: AbortSignal,
  onFail: () => void,
): { objectUrl: string; mediaSource: MediaSource } | null {
  if (typeof MediaSource === 'undefined') return null
  const mime = CODECS.find((codec) => MediaSource.isTypeSupported(codec))
  if (!mime) return null
  const mediaSource = new MediaSource()
  const objectUrl = URL.createObjectURL(mediaSource)
  video.src = objectUrl

  const run = async () => {
    await new Promise<void>((resolve) => {
      if (mediaSource.readyState === 'open') return resolve()
      mediaSource.addEventListener('sourceopen', () => resolve(), { once: true })
    })
    if (signal.aborted) return
    const sourceBuffer = mediaSource.addSourceBuffer(mime)
    const queue: Bytes[] = []
    let appending = false
    const pump = () => {
      if (appending || queue.length === 0 || signal.aborted) return
      const data = queue.shift()!
      appending = true
      sourceBuffer.onupdateend = () => {
        appending = false
        pump()
      }
      try {
        sourceBuffer.appendBuffer(data)
      } catch {
        appending = false
        onFail()
      }
    }
    const reader = await openLocalStream(url, signal)
    let pending: Bytes = new Uint8Array(new ArrayBuffer(0))
    let init: Bytes[] = []
    let moof: Bytes | null = null
    let ended = false
    for (;;) {
      const { value, done } = await reader.read()
      if (signal.aborted) return
      if (done) {
        ended = true
        break
      }
      pending = concatBytes(pending, new Uint8Array(value))
      for (;;) {
        if (pending.length < 8) break
        const size = new DataView(pending.buffer, pending.byteOffset, 8).getUint32(0)
        if (size < 8 || size > 16 * 1024 * 1024) throw new Error('bad fmp4 box')
        if (pending.length < size) break
        const box = pending.slice(0, size) as Bytes
        pending = pending.slice(size) as Bytes
        const type = boxType(box)
        if (type === 'ftyp' || type === 'moov') {
          init.push(box)
          // init 必须一次给全（moov 在 ftyp 之后），之后的 ftyp 不再重复追加。
          if (type === 'moov' && init.length > 1) {
            queue.push(concatBytes(init[0]!, init[1]!))
            init = []
            pump()
          }
        } else if (type === 'moof') {
          moof = box
        } else if (type === 'mdat' && moof) {
          queue.push(concatBytes(moof, box))
          moof = null
          pump()
        }
      }
    }
    if (ended) {
      // 服务端关流了（实例重建、viewer/off）：这是可靠的断流信号，交给上层重连。
      onFail()
      return
    }
    if (!signal.aborted) void video.play().catch(() => undefined)
  }
  run().catch(() => {
    if (!signal.aborted) onFail()
  })
  return { objectUrl, mediaSource }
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
  deviceControl,
  host = 'server',
  onClose,
}: {
  source: LocalViewerSource
  /** 页面正在显示的设备控制状态：viewer 的服务端快照可能滞后，空态以页面状态为准。 */
  deviceControl?: LocalAdbState
  /** 空态提示要说对接入入口：接入器模式没有「本机服务」。 */
  host?: 'server' | 'daemon'
  onClose: () => void
}) {
  const title = source === 'screen' ? '虚拟屏幕' : '浏览器'
  const [phase, setPhase] = useState<ViewerPhase>('loading')
  const [streamUrl, setStreamUrl] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [playing, setPlaying] = useState(false)
  const videoRef = useRef<HTMLVideoElement | null>(null)
  /** 每次打开 / 重试 +1：晚到的结果不能覆盖新一轮。 */
  const runIdRef = useRef(0)
  /** 是否已经要到流（或正在要）；收尾只在真的开过时调 stopViewer。 */
  const startedRef = useRef(false)
  /** 用户已经关掉查看器：自动重连的循环要停下，不能在关闭后又把流要回来。 */
  const closedRef = useRef(false)
  /** 连续「刚拿到就结束」的次数；流健康活过 STREAM_HEALTHY_MS 才清零。 */
  const streamEndsRef = useRef(0)

  const stop = useCallback(() => {
    if (!startedRef.current) return
    startedRef.current = false
    void localRuntime.stopViewer(source).catch(() => undefined)
  }, [source])

  const load = useCallback(
    async (keepLoading = false): Promise<LoadOutcome> => {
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
      if (runId !== runIdRef.current) return 'failed'

      // 状态读不到时不冒充「设备没连上」：按已连接给通用空态，由 startViewer 定论。
      const deviceState = deviceControl ?? status?.deviceState ?? 'connected'
      const text =
        source === 'screen'
          ? screenInfo(status?.screenState ?? 'off', deviceState, host)
          : browserInfo(status?.browserState ?? 'idle')
      const available =
        status === null ||
        (source === 'screen'
          ? status.screenState === 'on' && status.deviceState === 'connected'
          : status.browserState === 'running')
      if (!available) {
        if (!keepLoading) {
          setReason(text.hint || FALLBACK_HINT[source])
          setPhase('empty')
        }
        const starting = source === 'browser' && status?.browserState === 'starting'
        return starting ? 'starting' : 'unavailable'
      }

      let url: string | null = null
      try {
        url = await localRuntime.startViewer(source)
      } catch {
        if (runId === runIdRef.current && !keepLoading) setPhase('error')
        return 'failed'
      }
      if (runId !== runIdRef.current) {
        if (url) void localRuntime.stopViewer(source).catch(() => undefined)
        return 'failed'
      }
      if (!url) {
        if (!keepLoading) {
          setReason(text.hint || FALLBACK_HINT[source])
          setPhase('empty')
        }
        return 'unavailable'
      }
      startedRef.current = true
      setStreamUrl(url)
      setPhase('live')
      return 'live'
    },
    [source, stop, deviceControl, host],
  )

  /**
   * 流断了（服务端关流 / 取流失败）：实例可能正按新视口重建（尺寸变化），先有界重连；
   * 预算用完再按那一刻的状态决定是空态（源真的关了）还是错误态（源还在但没连上）。
   *
   * <p>「连续刚拿到就结束」达到上限时直接进错误态：避免服务端一直起不来的情况下，
   * 每 2 秒重建一次编码器。
   */
  const recheck = useCallback(async () => {
    streamEndsRef.current += 1
    if (streamEndsRef.current > MAX_STREAM_ENDS) {
      stop()
      setStreamUrl(null)
      setPlaying(false)
      setPhase('error')
      return
    }
    const readStatus = async (): Promise<LocalViewerStatus | null> => {
      try {
        return await localRuntime.viewerStatus()
      } catch {
        return null
      }
    }
    stop()
    setStreamUrl(null)
    setPlaying(false)
    setPhase('loading')
    // 只认 closedRef：load() 自己会递增 runId（它会作废旧的异步结果），拿 runId 比较会被误判成已取消。
    let unavailable = 0
    for (let attempt = 0; attempt < RECONNECT_ATTEMPTS; attempt++) {
      if (closedRef.current) return
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS))
        if (closedRef.current) return
      }
      const outcome = await load(true)
      if (outcome === 'live') return
      // 源连续两次都不可用就是真关了：别让用户对着转圈等满整个重连预算。
      unavailable = outcome === 'unavailable' ? unavailable + 1 : 0
      if (unavailable >= UNAVAILABLE_STREAK) break
    }
    if (closedRef.current) return
    const last = await readStatus()
    if (closedRef.current) return
    const stillThere =
      last !== null &&
      (source === 'screen'
        ? last.screenState === 'on' && last.deviceState === 'connected'
        : last.browserState === 'running' || last.browserState === 'starting')
    if (!stillThere) {
      const deviceState = deviceControl ?? last?.deviceState ?? 'connected'
      const text =
        source === 'screen'
          ? screenInfo(last?.screenState ?? 'off', deviceState, host)
          : browserInfo(last?.browserState ?? 'idle')
      setReason(text.hint || FALLBACK_HINT[source])
      setPhase('empty')
      return
    }
    setPhase('error')
  }, [source, stop, deviceControl, host, load])
  useEffect(() => {
    // 依赖变化（如 deviceControl 更新）会让 effect 重跑：重新挂载时复位，只有真的卸载才算关闭。
    closedRef.current = false
    void load()
    return () => {
      closedRef.current = true
      runIdRef.current += 1
      stop()
    }
  }, [load, stop])

  // 有流才接播放器：优先 MSE；不支持 MSE 时才退回 video 直连。
  useEffect(() => {
    const video = videoRef.current
    if (!video || !streamUrl) return
    const controller = new AbortController()
    const onFail = () => {
      if (!controller.signal.aborted) void recheck()
    }
    const attached = attachFmp4(video, streamUrl, controller.signal, onFail)
    if (!attached) video.src = streamUrl
    return () => {
      controller.abort()
      video.removeAttribute('src')
      video.load()
      if (attached) {
        try {
          if (attached.mediaSource.readyState === 'open') attached.mediaSource.endOfStream()
        } catch {
          // 已经关闭
        }
        URL.revokeObjectURL(attached.objectUrl)
      }
    }
  }, [streamUrl, recheck])

  // 一条流活过 STREAM_HEALTHY_MS 才算健康：把「刚拿到就结束」的计数清零。
  // 静止页面没有新帧但流是开着的，这样不会把「没有新画面」误判成断流。
  useEffect(() => {
    if (!streamUrl) return
    const timer = setTimeout(() => {
      streamEndsRef.current = 0
    }, STREAM_HEALTHY_MS)
    return () => clearTimeout(timer)
  }, [streamUrl])

  const close = useCallback(() => {
    closedRef.current = true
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
    <FullscreenSheet
      open
      onClose={close}
      title={title}
      header={<AttachmentPreviewToolbar title={title} tone="dark" onClose={close} />}
      variant="viewer"
      className="bg-black text-white"
      bodyClassName="flex flex-col overflow-hidden"
    >
      <div className="relative flex min-h-0 flex-1 items-center justify-center">
        {phase === 'live' && streamUrl ? (
          <>
            <video
              ref={videoRef}
              className="h-full w-full object-contain"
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
    </FullscreenSheet>
  )
}
