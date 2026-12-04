import type { IncomingHttpHeaders } from 'node:http2'
import { createServer as createHttp2Server, type ServerHttp2Stream } from 'node:http2'
import type { Hono } from 'hono'
import { handleDaemonRequest } from './daemon-http-handler'
import { stripHopByHopHeaders } from './hop-by-hop'
import { TunnelDuplex, type TunnelDuplexLimits, type TunnelSocket } from './tunnel-duplex'

/** Daemon 反向隧道固定路径，与 Server 侧 DAEMON_TUNNEL_PATH 一致。 */
export const DAEMON_TUNNEL_PATH = '/api/ws/daemon'
/** 就绪 probe 复用既有 wire 路由，不新增路由。 */
export const DAEMON_READINESS_PROBE_PATH = '/api/daemon/computer/verify'
/**
 * 隧道保活：daemon 主动发 WS ping。TCP 半开时不会触发 onclose，必须由本地 deadline 判定。
 * 10s 一轮 ping、20s 收不到 pong 即判死 → 最坏 <30s 检测到并重连。
 */
export const DEFAULT_TUNNEL_KEEPALIVE_INTERVAL_MS = 10_000
export const DEFAULT_TUNNEL_PONG_DEADLINE_MS = 20_000
/**
 * 入站背压 pause 期间读端被停：收不到 ping/pong，甚至收不到 close/error。
 * 期间冻结判定，但连续暂停超过该上限即主动重连。
 */
export const DEFAULT_TUNNEL_MAX_PAUSE_MS = 20_000

/** 与 Server 侧 DAEMON_TUNNEL_CLOSE 一一对应；Daemon 按此映射重连/终态。 */
export const DAEMON_TUNNEL_CLOSE = {
  ComputerTokenInvalid: 4401,
  ComputerDeleted: 4403,
  DaemonInstanceSuperseded: 4409,
  ProbeFailed: 1011,
} as const

export type DaemonTunnelCloseKind = 'token_invalid' | 'deleted' | 'superseded' | 'transient'

export interface DaemonTunnelClosed {
  readonly code: number
  readonly reason: string
  readonly kind: DaemonTunnelCloseKind
}

export class DaemonTunnelError extends Error {
  readonly kind: DaemonTunnelCloseKind
  readonly code: number | null

  constructor(kind: DaemonTunnelCloseKind, message: string, code: number | null = null) {
    super(message)
    this.name = 'DaemonTunnelError'
    this.kind = kind
    this.code = code
  }
}

export interface DaemonTunnelClientOptions {
  /** Server 基础地址（http/https）；隧道地址由它派生。 */
  readonly serverUrl: string
  readonly computerId: number
  readonly computerToken: string
  readonly instanceId: string
  /** 复用的既有 Hono app；隧道请求与本地 listener 走同一份 handleDaemonRequest。 */
  readonly app: Hono
  readonly platform?: string
  readonly arch?: string
  readonly buildId?: string
  /** 就绪 probe 成功服务后触发一次；PR3 由 RegisterController 消费。 */
  readonly onRegistered?: () => void
  readonly limits?: Partial<TunnelDuplexLimits>
  /** 保活节奏（毫秒）；测试可调小。 */
  readonly keepaliveIntervalMs?: number
  readonly pongDeadlineMs?: number
  readonly maxPauseMs?: number
  /** 可注入的 WebSocket 工厂；默认使用运行时全局 WebSocket（Bun 原生）。 */
  readonly createWebSocket?: (url: string, headers: Record<string, string>) => TunnelSocket
}

export interface DaemonTunnelConnection {
  /** WS 关闭后 resolve；kind 决定 RegisterController 是终态还是重连。 */
  readonly closed: Promise<DaemonTunnelClosed>
  close(): void
}

/**
 * Daemon 侧反向隧道客户端：主动出站连 Server 的 /api/ws/daemon，
 * 在 WS 字节流上跑 HTTP/2 server，并把请求交给既有 Hono app。
 *
 * 只负责一次连接的生命周期；退避重连由 RegisterController（PR3）驱动。
 */
export class DaemonTunnelClient {
  constructor(private readonly options: DaemonTunnelClientOptions) {}

  connect(signal?: AbortSignal): Promise<DaemonTunnelConnection> {
    const options = this.options
    const socket = (options.createWebSocket ?? defaultCreateWebSocket)(
      this.tunnelUrl(),
      this.headers(),
    )
    socket.binaryType = 'arraybuffer'
    const bridge = new TunnelDuplex(socket, options.limits)
    const h2 = createHttp2Server()

    let registered = false
    let settled = false
    let resolveReady!: (connection: DaemonTunnelConnection) => void
    let rejectReady!: (error: Error) => void
    let resolveClosed!: (info: DaemonTunnelClosed) => void
    const ready = new Promise<DaemonTunnelConnection>((resolve, reject) => {
      resolveReady = resolve
      rejectReady = reject
    })
    const closed = new Promise<DaemonTunnelClosed>((resolve) => {
      resolveClosed = resolve
    })
    const connection: DaemonTunnelConnection = {
      closed,
      close: () => {
        try {
          socket.close(1000, 'client close')
        } catch {
          /* already closed */
        }
      },
    }

    const abortListener = () => {
      try {
        socket.close(1000, 'connect aborted')
      } catch {
        /* already closed */
      }
      fail('transient', 'Daemon tunnel connection aborted', null)
    }

    const keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_TUNNEL_KEEPALIVE_INTERVAL_MS
    const pongDeadlineMs = options.pongDeadlineMs ?? DEFAULT_TUNNEL_PONG_DEADLINE_MS
    const maxPauseMs = options.maxPauseMs ?? DEFAULT_TUNNEL_MAX_PAUSE_MS
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null
    let lastPongAt = 0
    let pausedSince: number | null = null
    const onPong = () => {
      lastPongAt = Date.now()
    }
    const stopKeepalive = () => {
      if (keepaliveTimer) clearInterval(keepaliveTimer)
      keepaliveTimer = null
      socket.removeEventListener('pong', onPong)
    }
    const startKeepalive = () => {
      lastPongAt = Date.now()
      pausedSince = null
      socket.addEventListener('pong', onPong)
      keepaliveTimer = setInterval(() => {
        const now = Date.now()
        if (socket.isPaused) {
          // pause 期间读端被停：收不到 ping/pong，也收不到 close/error。
          // 冻结判定，只用连续暂停上限兜底，避免盲点无限期盖住断链。
          if (pausedSince === null) pausedSince = now
          else if (now - pausedSince >= maxPauseMs) {
            stopKeepalive()
            socket.terminate()
          }
          return
        }
        if (pausedSince !== null) {
          // 刚 resume：重新计时，避免用暂停前的 lastPongAt 误杀。
          pausedSince = null
          lastPongAt = now
        }
        if (now - lastPongAt >= pongDeadlineMs) {
          stopKeepalive()
          socket.terminate()
          return
        }
        if (socket.readyState === 1) {
          try {
            socket.ping()
          } catch {
            /* terminate/close will surface */
          }
        }
      }, keepaliveIntervalMs)
      keepaliveTimer.unref?.()
    }

    const cleanup = () => {
      stopKeepalive()
      signal?.removeEventListener('abort', abortListener)
      try {
        h2.close()
      } catch {
        /* already closed */
      }
    }

    const fail = (kind: DaemonTunnelCloseKind, message: string, code: number | null) => {
      if (settled) return
      settled = true
      cleanup()
      // Bun 1.4.4 的 close 会等对端关闭握手（默认最多 30s）；失败路径必须立刻释放，
      // 否则重连和状态上报会被拖住。正常 stop 仍走 connection.close() 的优雅关闭。
      try {
        socket.terminate()
      } catch {
        /* already closed */
      }
      rejectReady(new DaemonTunnelError(kind, message, code))
    }

    const markRegistered = () => {
      if (registered || settled) return
      registered = true
      settled = true
      try {
        options.onRegistered?.()
      } catch (error) {
        console.error('[daemon-tunnel-client] onRegistered failed:', error)
      }
      resolveReady(connection)
    }

    socket.onmessage = (event) => {
      bridge.receive(toBytes(event.data))
    }
    socket.onerror = () => {
      fail('transient', 'Daemon tunnel websocket error', null)
    }
    socket.onclose = (event) => {
      const info = mapCloseCode(event.code, event.reason)
      bridge.endFromSocket()
      cleanup()
      if (!settled) {
        settled = true
        rejectReady(
          new DaemonTunnelError(
            info.kind,
            info.reason || `Daemon tunnel closed (${event.code})`,
            event.code,
          ),
        )
      }
      resolveClosed(info)
    }
    socket.onopen = () => {
      // B17：必须在同一 tick 内挂好 h2 读端；Server 的 h2 client 在升级后立即
      // 发 preface/SETTINGS，任何 await 都会丢掉这段早期字节并触发 Protocol error。
      h2.on('stream', (stream, headers) => {
        void handleTunnelStream(stream as ServerHttp2Stream, headers, options.app, markRegistered)
      })
      h2.on('error', (error) => {
        const failure = error instanceof Error ? error : new Error(String(error))
        if (!registered) fail('transient', failure.message, null)
        bridge.errorFromSocket(failure)
      })
      try {
        ;(h2 as unknown as { emit: (event: string, socket: unknown) => void }).emit(
          'connection',
          bridge.stream,
        )
      } catch (error) {
        fail('transient', error instanceof Error ? error.message : String(error), null)
        return
      }
      startKeepalive()
    }

    if (signal) {
      if (signal.aborted) {
        abortListener()
      } else {
        signal.addEventListener('abort', abortListener, { once: true })
      }
    }
    return ready
  }

  private tunnelUrl(): string {
    const url = new URL(DAEMON_TUNNEL_PATH, this.options.serverUrl)
    if (url.protocol === 'http:') url.protocol = 'ws:'
    else if (url.protocol === 'https:') url.protocol = 'wss:'
    return url.toString()
  }

  private headers(): Record<string, string> {
    const options = this.options
    return {
      authorization: `Computer ${options.computerToken}`,
      'x-beecodeai-computer-id': String(options.computerId),
      'x-beecodeai-instance-id': options.instanceId,
      'x-beecodeai-platform': options.platform ?? process.platform,
      'x-beecodeai-arch': options.arch ?? process.arch,
      ...(options.buildId ? { 'x-beecodeai-build': options.buildId } : {}),
    }
  }
}

function defaultCreateWebSocket(url: string, headers: Record<string, string>): TunnelSocket {
  // Bun 原生 WebSocket 的第二个参数扩展支持 { headers }；类型上按浏览器 API 声明。
  return new WebSocket(url, { headers } as unknown as string[]) as unknown as TunnelSocket
}

export function mapCloseCode(code: number, reason: string): DaemonTunnelClosed {
  switch (code) {
    case DAEMON_TUNNEL_CLOSE.ComputerTokenInvalid:
      return { code, reason, kind: 'token_invalid' }
    case DAEMON_TUNNEL_CLOSE.ComputerDeleted:
      return { code, reason, kind: 'deleted' }
    case DAEMON_TUNNEL_CLOSE.DaemonInstanceSuperseded:
      return { code, reason, kind: 'superseded' }
    default:
      return { code, reason, kind: 'transient' }
  }
}

function toBytes(data: unknown): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
  if (typeof data === 'string') return new TextEncoder().encode(data)
  throw new Error('UnsupportedTunnelFrame')
}

/**
 * 处理一个 h2 stream：收集小 JSON 请求体 -> 共享 handleDaemonRequest -> 流式回包。
 * 回包剥逐跳头但保留 content-length；写入遵循 h2 drain 与 WS 背压。
 */
export async function handleTunnelStream(
  stream: ServerHttp2Stream,
  headers: IncomingHttpHeaders,
  app: Hono,
  onProbe: () => void,
): Promise<void> {
  const method = String(headers[':method'] ?? 'GET').toUpperCase()
  const path = String(headers[':path'] ?? '/')
  const abort = new AbortController()
  let cancelled = false
  stream.on('aborted', () => {
    cancelled = true
    abort.abort()
  })
  stream.on('close', () => {
    if (!stream.writableEnded) {
      cancelled = true
      abort.abort()
    }
  })

  const requestHeaders = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':')) continue
    if (Array.isArray(value)) for (const item of value) requestHeaders.append(name, item)
    else if (value !== undefined) requestHeaders.append(name, String(value))
  }

  let body: Buffer | undefined
  if (method !== 'GET' && method !== 'HEAD') {
    const chunks: Buffer[] = []
    try {
      for await (const chunk of stream) chunks.push(Buffer.from(chunk))
    } catch {
      return
    }
    if (!cancelled && chunks.length > 0) body = Buffer.concat(chunks)
  }
  if (cancelled || stream.destroyed) return

  let response: Response
  try {
    response = await handleDaemonRequest(
      app,
      new Request(`http://daemon.tunnel${path}`, {
        method,
        headers: requestHeaders,
        body: body as BodyInit | undefined,
        signal: abort.signal,
      }),
    )
  } catch {
    if (!cancelled && !stream.destroyed && !stream.writableEnded) {
      stream.respond({ ':status': 500 })
      stream.end()
    }
    return
  }

  if (path === DAEMON_READINESS_PROBE_PATH && response.ok) {
    void response
      .clone()
      .json()
      .then((payload) => {
        if ((payload as { success?: unknown } | null)?.success === true) onProbe()
      })
      .catch(() => {
        /* non-JSON readiness response is not a successful probe */
      })
  }

  if (cancelled || stream.destroyed || stream.writableEnded) return
  const responseHeaders: Record<string, string> = {}
  stripHopByHopHeaders(response.headers).forEach((value, name) => {
    responseHeaders[name] = value
  })
  stream.respond({ ':status': response.status, ...responseHeaders })

  if (response.body) {
    const reader = response.body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (cancelled || stream.destroyed) {
          await reader.cancel().catch(() => undefined)
          break
        }
        if (!stream.write(value)) await waitForDrain(stream, abort.signal)
      }
    } catch {
      /* client cancelled or stream aborted; fall through to end() */
    }
  }
  if (!stream.writableEnded && !stream.destroyed) stream.end()
}

function waitForDrain(stream: ServerHttp2Stream, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve()
      return
    }
    const cleanup = () => {
      stream.off('drain', onDrain)
      signal.removeEventListener('abort', onAbort)
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onAbort = () => {
      cleanup()
      resolve()
    }
    stream.once('drain', onDrain)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}
