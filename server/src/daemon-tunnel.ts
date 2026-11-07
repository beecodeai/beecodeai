import type { IncomingMessage } from 'node:http'
import {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  connect as connectHttp2,
  constants as h2Constants,
} from 'node:http2'
import type { Duplex } from 'node:stream'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws'
import { type CommittedChangePublisher, recordSessionChange } from './committed-changes.js'
import type { ComputerReachabilityService } from './computer-reachability.js'
import type { ServerDatabase } from './db/database.js'
import { computers, sessions } from './db/schema.js'
import { constantTimeEqual, type SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

/** Daemon 反向隧道固定路径；升级分发器按此路径把 socket 交给本模块。 */
export const DAEMON_TUNNEL_PATH = '/api/ws/daemon'
/** 隧道内 HTTP/2 的伪 authority；真实寻址只走 computerId 内存索引。 */
export const DAEMON_TUNNEL_AUTHORITY = 'daemon.tunnel'

/** 隧道拒绝原因必须通过 WS close code 传递（HTTP 非 101 无法带原因）。 */
export const DAEMON_TUNNEL_CLOSE = {
  ComputerTokenInvalid: 4401,
  ComputerDeleted: 4403,
  DaemonInstanceSuperseded: 4409,
  ProbeFailed: 1011,
} as const

/** 应用层并发上限：Bun 的 node:http2 忽略 peerMaxConcurrentStreams，必须自己限流。 */
export const MAX_INFLIGHT_RPC_STREAMS = 256
export const MAX_QUEUED_RPC_STREAMS = 512
/** 长连订阅不占 RPC 槽，单独保护上限，避免数据面饿死控制面。 */
export const MAX_SUBSCRIPTION_STREAMS = 1024
/**
 * Server 侧 dead-tunnel 判死节奏：10s 一轮 ping，连续 2 次 miss 即移除 entry（约 20–30s 收口
 * offline）。不能只靠 daemon 自愈——被挂起/休眠时 daemon 无法自救，必须由 Server 侧兜底。
 */
export const TUNNEL_PING_INTERVAL_MS = 10_000
export const TUNNEL_PING_MISS_LIMIT = 2
export const TUNNEL_AUTH_TIMEOUT_MS = 10_000
/**
 * 就绪 probe 的上限。probe 之前 entry 还没装上、ping 兜底还没启动：一旦这一帧丢了
 * 或 Daemon 卡住，两边都会停在"注册中"（Daemon 等 ready，Server 等 probe）。
 * 超时后按 ProbeFailed 拒绝，Daemon 走既有退避重连。
 */
export const TUNNEL_READY_PROBE_TIMEOUT_MS = 10_000

const SUBSCRIPTION_PATH_SUFFIX = '/api/daemon/session/messagesStream'

export type TunnelStreamKind = 'rpc' | 'subscription'

export interface TunnelStreamLimits {
  readonly maxInflightRpc: number
  readonly maxQueuedRpc: number
  readonly maxSubscriptions: number
}

interface RpcWaiter {
  settle(): void
  signal: AbortSignal | undefined
}

function abortError(): Error {
  const error = new Error('Daemon tunnel request aborted')
  error.name = 'AbortError'
  return error
}

/** 每个 computerId 一份的应用层双池；acquired 同步取槽，queued 需等 waitForRpcSlot。 */
export class TunnelConcurrency {
  private inflightRpc = 0
  private readonly rpcWaiters: RpcWaiter[] = []
  private subscriptions = 0

  constructor(private readonly limits: TunnelStreamLimits) {}

  tryAcquire(kind: TunnelStreamKind): 'acquired' | 'busy' | 'queued' {
    if (kind === 'subscription') {
      if (this.subscriptions < this.limits.maxSubscriptions) {
        this.subscriptions += 1
        return 'acquired'
      }
      return 'busy'
    }
    if (this.inflightRpc < this.limits.maxInflightRpc) {
      this.inflightRpc += 1
      return 'acquired'
    }
    if (this.rpcWaiters.length >= this.limits.maxQueuedRpc) return 'busy'
    return 'queued'
  }

  waitForRpcSlot(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false
      const onAbort = () => {
        const index = this.rpcWaiters.indexOf(waiter)
        if (index >= 0) this.rpcWaiters.splice(index, 1)
        if (settled) return
        settled = true
        if (signal) signal.removeEventListener('abort', onAbort)
        reject(abortError())
      }
      const waiter: RpcWaiter = {
        signal,
        settle: () => {
          if (settled) return
          settled = true
          if (signal) signal.removeEventListener('abort', onAbort)
          resolve()
        },
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.rpcWaiters.push(waiter)
    })
  }

  release(kind: TunnelStreamKind): void {
    if (kind === 'subscription') {
      if (this.subscriptions > 0) this.subscriptions -= 1
      return
    }
    const next = this.rpcWaiters.shift()
    if (next) {
      next.settle()
      return
    }
    if (this.inflightRpc > 0) this.inflightRpc -= 1
  }

  stats(): { inflightRpc: number; queuedRpc: number; subscriptions: number } {
    return {
      inflightRpc: this.inflightRpc,
      queuedRpc: this.rpcWaiters.length,
      subscriptions: this.subscriptions,
    }
  }
}

export function isSubscriptionPath(pathname: string): boolean {
  return pathname.endsWith(SUBSCRIPTION_PATH_SUFFIX)
}

/** 队列溢出时必须本地合成 fetch 语义的 503 Response（不 throw，否则被归类 ComputerOffline）。 */
export function daemonBusyResponse(): Response {
  return new Response(JSON.stringify({ code: 'DaemonBusy', message: 'Daemon tunnel is busy' }), {
    status: 503,
    headers: { 'content-type': 'application/json' },
  })
}

function requestUrl(input: string | URL | Request): URL {
  if (typeof input === 'string') return new URL(input, `http://${DAEMON_TUNNEL_AUTHORITY}`)
  if (input instanceof URL) return input
  return new URL(input.url)
}

/** 把 h2 client session 适配成 fetch：URL 只取 path/query，authority 固定为隧道伪域。 */
export function createTunnelFetch(
  session: ClientHttp2Session,
  computerToken?: string,
): typeof fetch {
  const impl = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> =>
    await new Promise<Response>((resolve, reject) => {
      const url = requestUrl(input)
      const method = (init?.method ?? 'GET').toUpperCase()
      const headers = new Headers(init?.headers)
      if (computerToken && !headers.has('authorization'))
        headers.set('authorization', `Computer ${computerToken}`)
      const outbound: Record<string, string> = {
        ':method': method,
        ':path': url.pathname + url.search,
        ':authority': DAEMON_TUNNEL_AUTHORITY,
      }
      headers.forEach((value, key) => {
        const name = key.toLowerCase()
        if (name === 'host' || name === 'connection') return
        outbound[name] = value
      })
      let sessionGoingAway = false
      session.once('goaway', () => {
        sessionGoingAway = true
      })
      let stream: ClientHttp2Stream
      try {
        stream = session.request(outbound)
      } catch (error) {
        reject(error)
        return
      }
      let responded = false
      let bodySettled = false
      let bodyController: ReadableStreamDefaultController<Uint8Array> | null = null
      /** 响应体已接收字节数，以及声明的 content-length（无/非法为 null），用于按帧判完整。 */
      let receivedBytes = 0
      let declaredLength: number | null = null
      /** 只 settle 一次：响应头之前 reject Promise，之后 error/close 响应体。 */
      const settleBody = (error?: Error): void => {
        if (bodySettled) return
        bodySettled = true
        try {
          if (error) bodyController?.error(error)
          else bodyController?.close()
        } catch {
          /* already closed */
        }
      }
      /** 与直接 HTTP 一致：取消请求必须让请求失败；已拿到响应头时也要让响应体读取失败。 */
      const abortRequest = (): void => {
        if (responded) settleBody(abortError())
        else reject(abortError())
        stream.close(h2Constants.NGHTTP2_CANCEL)
      }
      stream.on('error', (error) => {
        const closed = session.destroyed || sessionGoingAway
        if (!responded) {
          reject(closed ? new Error('TunnelStreamClosed') : error)
          return
        }
        // Bun 在本地销毁 h2 session 时给的是通用取消错误；统一成隧道关闭，
        // 避免调用方按字符串分支（Node 走 close/rstCode 路径）。
        settleBody(closed ? new Error('TunnelStreamClosed') : error)
      })
      stream.on('aborted', () => {
        if (!responded) reject(new Error('TunnelStreamAborted'))
        else settleBody(new Error('TunnelStreamAborted'))
      })
      /** 记录 END_STREAM 是否在会话仍存活时到达：正常结束为 true，传输中断被 Node 补出的 end 为 false。 */
      let endedWhileSessionLive = false
      stream.on('end', () => {
        if (!session.destroyed) endedWhileSessionLive = true
      })
      stream.on('close', () => {
        if (!responded) {
          reject(new Error('TunnelStreamClosed'))
          return
        }
        // 响应头之后：对端在会话存活时发来 END_STREAM（rstCode=0）才算正常结束；
        // 会话/连接中断（session.destroyed 或 rstCode≠0）必须报错，否则会把半截响应当成完整响应。
        const lengthSatisfied = declaredLength !== null && receivedBytes === declaredLength
        // 声明了 content-length 就必须逐字节满足；不能再让 END_STREAM 覆盖长度不符。
        // 未声明长度时才依赖 rstCode/END_STREAM；Bun 的 rstCode/会话状态不可靠，本地销毁已在 error 分支收口。
        const complete =
          lengthSatisfied ||
          (declaredLength === null &&
            stream.rstCode === h2Constants.NGHTTP2_NO_ERROR &&
            endedWhileSessionLive &&
            !session.destroyed &&
            !sessionGoingAway)
        settleBody(complete ? undefined : new Error('TunnelStreamClosed'))
      })
      stream.on('response', (incoming) => {
        responded = true
        const status = Number(incoming[':status'] ?? 502)
        const responseHeaders = new Headers()
        for (const [key, value] of Object.entries(incoming)) {
          if (key.startsWith(':')) continue
          if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item)
          else if (value !== undefined) responseHeaders.append(key, String(value))
        }
        const lengthHeader = responseHeaders.get('content-length')
        declaredLength =
          lengthHeader !== null && /^\d+$/.test(lengthHeader) ? Number(lengthHeader) : null
        const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304
        if (noBody) {
          stream.on('data', () => {})
          resolve(new Response(null, { status, headers: responseHeaders }))
          return
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            bodyController = controller
            stream.on('data', (chunk: Buffer) => {
              // cancel 后底层 h2 stream 仍可能吐出一个在途 data 帧；必须守卫，
              // 否则对已关闭的 controller enqueue 会抛未处理异常（取消即崩进程）。
              if (bodySettled) return
              receivedBytes += chunk.length
              controller.enqueue(new Uint8Array(chunk))
              if ((controller.desiredSize ?? 1) <= 0) stream.pause()
            })
          },
          pull() {
            if (!bodySettled) stream.resume()
          },
          cancel() {
            if (bodySettled) return
            bodySettled = true
            stream.close(h2Constants.NGHTTP2_CANCEL)
          },
        })
        resolve(new Response(body, { status, headers: responseHeaders }))
      })
      const signal = init?.signal
      if (signal) {
        if (signal.aborted) {
          abortRequest()
          return
        }
        signal.addEventListener('abort', abortRequest, { once: true })
      }
      writeRequestBody(stream, init?.body)
    })
  return impl as typeof fetch
}

function writeRequestBody(stream: ClientHttp2Stream, body: unknown): void {
  if (body === undefined || body === null) {
    stream.end()
    return
  }
  if (typeof body === 'string') {
    stream.end(body)
    return
  }
  if (body instanceof Uint8Array) {
    stream.end(Buffer.from(body))
    return
  }
  if (body instanceof ArrayBuffer) {
    stream.end(Buffer.from(body))
    return
  }
  // PR1 的调用方只发 JSON 字符串或二进制 Buffer；流式请求体留给 PR3 需要时再加。
  stream.destroy(new Error('UnsupportedTunnelRequestBody'))
}

function releaseOnConsume(
  body: ReadableStream<Uint8Array>,
  release: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          release()
          return
        }
        controller.enqueue(value)
      } catch (error) {
        release()
        controller.error(error)
      }
    },
    async cancel(reason) {
      release()
      await reader.cancel(reason)
    },
  })
}

interface TunnelComputerRow {
  readonly id: number
  readonly instanceId: string | null
  readonly computerToken: string | null
  readonly platform: string | null
  readonly arch: string | null
  readonly lastReportSeq: number
  readonly deletedAt: number | null
}

type AuthResult =
  | { ok: true; computerId: number; computerToken: string; row: TunnelComputerRow }
  | { ok: false; code: keyof typeof DAEMON_TUNNEL_CLOSE | 'Invalid' }

interface TunnelEntry {
  readonly computerId: number
  readonly instanceId: string
  readonly computerToken: string
  readonly ws: WebSocket
  readonly session: ClientHttp2Session
  readonly fetch: typeof fetch
  readonly concurrency: TunnelConcurrency
  readonly connectedAt: number
  lastSeenAt: number
  ready: boolean
  missedPongs: number
  pingTimer: ReturnType<typeof setInterval> | null
}

export interface DaemonTunnelDependencies {
  readonly db: ServerDatabase
  readonly secretBox: SecretBox
  readonly committedChanges: CommittedChangePublisher
  readonly computerReachability: ComputerReachabilityService
  /** 注册成功后补发 desiredState=ended 会话的 stop（best-effort；未注入时不做）。 */
  readonly enqueueComputer?: (computerId: number) => void
  readonly recoverComputer?: (computerId: number) => void
}

export interface DaemonTunnelOptions {
  readonly streamLimits?: Partial<TunnelStreamLimits>
  readonly now?: () => number
  readonly pingIntervalMs?: number
  readonly pingMissLimit?: number
  readonly authTimeoutMs?: number
  readonly readyProbeTimeoutMs?: number
  /**
   * 生命周期钩子：在注册 CAS 提交之后、就绪 probe 之前运行。
   * 生产不设置；测试用它制造慢 probe 来断言 B17（不丢早期 SETTINGS 帧），
   * 也用于断言「落库先于 probe」的注册顺序不变量。
   */
  readonly beforeProbe?: (info: { computerId: number; instanceId: string }) => void | Promise<void>
  /**
   * 生命周期钩子：在 authenticate 读取 computers 行之后、注册 CAS 提交之前运行。
   * 生产不设置；测试用它模拟并发实例在读取之后、CAS 之前改写 instanceId，
   * 断言 CAS 失败时不执行在途会话收口。
   */
  readonly beforeRegistration?: (info: {
    computerId: number
    instanceId: string
  }) => void | Promise<void>
}

/**
 * Server 侧 Daemon 反向隧道注册表。
 *
 * 纯内存持有 computerId 到 instanceId/ws/h2session/双池；隧道 CAS 只更新
 * instanceId/platform/arch/lastSeenAt；Daemon 地址不落库，按 computerId 在内存寻址。
 */
export class DaemonTunnelRegistry {
  private readonly wss = new WebSocketServer({ noServer: true })
  private readonly entries = new Map<number, TunnelEntry>()
  private readonly limits: TunnelStreamLimits
  private readonly now: () => number
  private readonly pingIntervalMs: number
  private readonly pingMissLimit: number
  private readonly authTimeoutMs: number
  private readonly readyProbeTimeoutMs: number
  private readonly beforeProbe: DaemonTunnelOptions['beforeProbe']
  private readonly beforeRegistration: DaemonTunnelOptions['beforeRegistration']

  constructor(
    private readonly deps: DaemonTunnelDependencies,
    options: DaemonTunnelOptions = {},
  ) {
    this.limits = {
      maxInflightRpc: options.streamLimits?.maxInflightRpc ?? MAX_INFLIGHT_RPC_STREAMS,
      maxQueuedRpc: options.streamLimits?.maxQueuedRpc ?? MAX_QUEUED_RPC_STREAMS,
      maxSubscriptions: options.streamLimits?.maxSubscriptions ?? MAX_SUBSCRIPTION_STREAMS,
    }
    this.now = options.now ?? Date.now
    this.pingIntervalMs = options.pingIntervalMs ?? TUNNEL_PING_INTERVAL_MS
    this.pingMissLimit = options.pingMissLimit ?? TUNNEL_PING_MISS_LIMIT
    this.authTimeoutMs = options.authTimeoutMs ?? TUNNEL_AUTH_TIMEOUT_MS
    this.readyProbeTimeoutMs = options.readyProbeTimeoutMs ?? TUNNEL_READY_PROBE_TIMEOUT_MS
    this.beforeProbe = options.beforeProbe
    this.beforeRegistration = options.beforeRegistration
  }

  /**
   * 处理 /api/ws/daemon 升级。硬约束（B17）：接受升级后必须同步挂 h2 读端，
   * 不能先 await 鉴权/CAS/probe——Bun h2 server 在连接后立即发 SETTINGS，延迟挂流会丢帧。
   */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const duplex = createWebSocketStream(ws)
      const session = connectHttp2(`http://${DAEMON_TUNNEL_AUTHORITY}`, {
        createConnection: () => duplex,
      })
      this.guardSession(session, ws)
      void this.registerConnection(req, ws, session).catch(() => {
        this.reject(ws, session, 'ProbeFailed', 'Daemon tunnel registration failed')
      })
    })
  }

  isReachable(computerId: number): boolean {
    const entry = this.entries.get(computerId)
    return entry?.ready === true && entry.ws.readyState === WebSocket.OPEN
  }

  recordSuccess(computerId: number): void {
    const entry = this.entries.get(computerId)
    if (!entry) return
    const at = this.now()
    entry.lastSeenAt = at
    this.deps.computerReachability.notePersistedEvidence(computerId, at)
  }

  fetcherFor(computerId: number): typeof fetch {
    return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
      this.fetchViaTunnel(computerId, input, init)) as typeof fetch
  }

  /** 中心撤权/删除后按 computerId 有界断开隧道；不等待远端确认。 */
  disconnect(computerId: number): void {
    const entry = this.entries.get(computerId)
    if (entry) this.removeEntry(computerId, entry)
  }

  inflightStats(computerId: number): ReturnType<TunnelConcurrency['stats']> {
    return (
      this.entries.get(computerId)?.concurrency.stats() ?? {
        inflightRpc: 0,
        queuedRpc: 0,
        subscriptions: 0,
      }
    )
  }

  async close(): Promise<void> {
    for (const [computerId, entry] of [...this.entries]) this.removeEntry(computerId, entry)
    await new Promise<void>((resolve) => this.wss.close(() => resolve()))
  }

  private async fetchViaTunnel(
    computerId: number,
    input: Parameters<typeof fetch>[0],
    init: Parameters<typeof fetch>[1],
  ): Promise<Response> {
    const entry = this.entries.get(computerId)
    if (!entry?.ready || entry.ws.readyState !== WebSocket.OPEN) throw new Error('ComputerOffline')
    const kind: TunnelStreamKind = isSubscriptionPath(requestUrl(input).pathname)
      ? 'subscription'
      : 'rpc'
    const outcome = entry.concurrency.tryAcquire(kind)
    if (outcome === 'busy') return daemonBusyResponse()
    if (outcome === 'queued') await entry.concurrency.waitForRpcSlot(init?.signal ?? undefined)
    let released = false
    const release = () => {
      if (released) return
      released = true
      entry.concurrency.release(kind)
    }
    try {
      const response = await entry.fetch(input, init)
      this.recordSuccess(computerId)
      if (response.body === null) {
        release()
        return response
      }
      return new Response(releaseOnConsume(response.body, release), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    } catch (error) {
      release()
      throw error
    }
  }

  private async registerConnection(
    req: IncomingMessage,
    ws: WebSocket,
    session: ClientHttp2Session,
  ): Promise<void> {
    const auth = await this.withTimeout(this.authenticate(req.headers.authorization))
    if (!auth.ok) {
      this.reject(ws, session, auth.code, 'Daemon tunnel authentication failed')
      return
    }
    const instanceId = headerValue(req, 'x-beecodeai-instance-id')
    if (!instanceId) {
      this.reject(ws, session, 'ComputerTokenInvalid', 'Missing instance id')
      return
    }
    const existing = this.entries.get(auth.computerId)
    if (existing && existing.instanceId !== instanceId) {
      this.reject(ws, session, 'DaemonInstanceSuperseded', 'Another instance is current')
      return
    }
    const platform = headerValue(req, 'x-beecodeai-platform')
    const arch = headerValue(req, 'x-beecodeai-arch')
    const previousInstanceId = auth.row.instanceId
    if (this.beforeRegistration)
      await this.beforeRegistration({ computerId: auth.computerId, instanceId })
    // 先提交注册 CAS、再发送就绪 probe：daemon 只在 probe 成功后才开始上报 heartbeat，
    // probe 晚于落库才能保证新实例的首个 heartbeat 看到已提交的 instanceId，不会被误判 superseded。
    const persisted = await this.persistRegistration({
      computerId: auth.computerId,
      instanceId,
      currentInstanceId: previousInstanceId,
      platform,
      arch,
    })
    if (!persisted) {
      this.reject(ws, session, 'DaemonInstanceSuperseded', 'Computer registration changed')
      return
    }
    const revertRegistration = async (): Promise<void> => {
      if (previousInstanceId === instanceId) return
      await this.revertRegistration({
        computerId: auth.computerId,
        instanceId,
        previousInstanceId,
        previousLastReportSeq: auth.row.lastReportSeq,
      })
    }
    if (this.beforeProbe) await this.beforeProbe({ computerId: auth.computerId, instanceId })
    const probeFetch = createTunnelFetch(session, auth.computerToken)
    let probe: Response
    try {
      probe = await probeFetch(`http://${DAEMON_TUNNEL_AUTHORITY}/api/daemon/computer/verify`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ computerId: auth.computerId, instanceId }),
        signal: AbortSignal.timeout(this.readyProbeTimeoutMs),
      })
    } catch {
      await revertRegistration()
      this.reject(ws, session, 'ProbeFailed', 'Daemon readiness probe failed')
      return
    }
    const probeBody = await probe.json().catch(() => undefined)
    if (!probe.ok || (probeBody as { success?: unknown } | undefined)?.success !== true) {
      await revertRegistration()
      this.reject(ws, session, 'ProbeFailed', 'Daemon readiness probe rejected')
      return
    }
    if (ws.readyState !== WebSocket.OPEN) {
      await revertRegistration()
      this.destroySession(session)
      return
    }
    const currentEntry = this.entries.get(auth.computerId)
    if (currentEntry !== undefined && currentEntry !== existing) {
      // probe 往返期间已有另一个实例完成注册并装上 entry；不要用本实例覆盖它。
      // revertRegistration 的条件更新在 DB 已被对方改写时是 no-op，不会回退对方的注册。
      await revertRegistration()
      this.destroySession(session)
      return
    }
    if (existing) this.removeEntry(auth.computerId, existing)
    const entry: TunnelEntry = {
      computerId: auth.computerId,
      instanceId,
      computerToken: auth.computerToken,
      ws,
      session,
      fetch: probeFetch,
      concurrency: new TunnelConcurrency(this.limits),
      connectedAt: this.now(),
      lastSeenAt: this.now(),
      ready: true,
      missedPongs: 0,
      pingTimer: null,
    }
    this.entries.set(auth.computerId, entry)
    // entry 已就位，此刻 isTunnelReachable=true；立即把可达性刷成 online 并在变更时 publish。
    // 否则 persistRegistration/removeEntry 先发的 offline 会停在内网态，订阅方要等下一次
    // 心跳（≤30s）才看到恢复——正是休眠→唤醒重连最需要即时反馈的场景。
    this.deps.computerReachability.notePersistedEvidence(auth.computerId, this.now())
    this.startHeartbeat(entry)
    ws.on('close', () => this.removeEntry(auth.computerId, entry))
    ws.on('error', () => this.removeEntry(auth.computerId, entry))
    console.log(
      '[daemon-tunnel] connected computerId=' +
        auth.computerId +
        ' instanceId=' +
        instanceId +
        ' build=' +
        (headerValue(req, 'x-beecodeai-build') ?? 'unknown'),
    )
  }

  private guardSession(session: ClientHttp2Session, ws: WebSocket): void {
    session.on('error', () => {
      if (ws.readyState === WebSocket.OPEN) ws.terminate()
    })
    session.on('goaway', () => {
      if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'h2 goaway')
    })
    session.on('close', () => {
      if (ws.readyState === WebSocket.OPEN) ws.terminate()
    })
  }

  private startHeartbeat(entry: TunnelEntry): void {
    entry.pingTimer = setInterval(() => {
      if (entry.ws.readyState !== WebSocket.OPEN) return
      if (entry.missedPongs >= this.pingMissLimit) {
        entry.ws.terminate()
        return
      }
      entry.missedPongs += 1
      try {
        entry.ws.ping()
      } catch {
        entry.ws.terminate()
      }
    }, this.pingIntervalMs)
    entry.pingTimer.unref?.()
    entry.ws.on('pong', () => {
      entry.missedPongs = 0
    })
  }

  private removeEntry(computerId: number, entry: TunnelEntry): void {
    if (this.entries.get(computerId) !== entry) return
    this.entries.delete(computerId)
    // entry 已移除，isTunnelReachable 现在为 false；立即把可达性收口为 offline 并发布事件。
    this.deps.computerReachability.notePersistedEvidence(computerId, entry.lastSeenAt)
    if (entry.pingTimer) clearInterval(entry.pingTimer)
    entry.pingTimer = null
    entry.ready = false
    if (entry.ws.readyState === WebSocket.OPEN) entry.ws.terminate()
    this.destroySession(entry.session)
    console.log(
      '[daemon-tunnel] disconnected computerId=' +
        computerId +
        ' instanceId=' +
        entry.instanceId +
        ' durationMs=' +
        (this.now() - entry.connectedAt),
    )
  }

  private destroySession(session: ClientHttp2Session): void {
    try {
      if (!session.closed) session.destroy()
    } catch {
      /* already destroyed */
    }
  }

  private reject(
    ws: WebSocket,
    session: ClientHttp2Session,
    code: keyof typeof DAEMON_TUNNEL_CLOSE | 'Invalid',
    reason: string,
  ): void {
    const closeCode =
      code === 'Invalid' ? DAEMON_TUNNEL_CLOSE.ComputerTokenInvalid : DAEMON_TUNNEL_CLOSE[code]
    console.log(`[daemon-tunnel] rejected code=${closeCode} reason=${reason}`)
    try {
      if (ws.readyState === WebSocket.OPEN) ws.close(closeCode, reason)
      else ws.terminate()
    } catch {
      ws.terminate()
    }
    this.destroySession(session)
  }

  private async authenticate(authorization: string | undefined): Promise<AuthResult> {
    const match = /^([^\s]+)[ \t]+([^\s]+)$/.exec(authorization ?? '')
    if (match?.[1]?.toLowerCase() !== 'computer') return { ok: false, code: 'ComputerTokenInvalid' }
    const token = /^([1-9][0-9]*)\.([A-Za-z0-9_-]{43})$/.exec(match[2] ?? '')
    if (!token) return { ok: false, code: 'ComputerTokenInvalid' }
    const computerId = Number(token[1])
    const [row] = await this.deps.db.orm
      .select({
        id: computers.id,
        instanceId: computers.instanceId,
        computerToken: computers.computerToken,
        platform: computers.platform,
        arch: computers.arch,
        lastReportSeq: computers.lastReportSeq,
        deletedAt: computers.deletedAt,
      })
      .from(computers)
      .where(eq(computers.id, computerId))
      .limit(1)
    if (!row) return { ok: false, code: 'ComputerTokenInvalid' }
    if (row.deletedAt !== null) return { ok: false, code: 'ComputerDeleted' }
    if (!row.computerToken) return { ok: false, code: 'ComputerTokenInvalid' }
    const storedToken = this.deps.secretBox.open(
      SECRET_AAD.computersComputerToken,
      row.computerToken,
    )
    if (!constantTimeEqual(storedToken, token[0]!))
      return { ok: false, code: 'ComputerTokenInvalid' }
    return { ok: true, computerId, computerToken: storedToken, row }
  }

  private async persistRegistration(input: {
    computerId: number
    instanceId: string
    currentInstanceId: string | null
    platform: string | null
    arch: string | null
  }): Promise<boolean> {
    const at = this.now()
    let updated = 0
    let instanceChanged = false
    await this.deps.committedChanges.transaction(this.deps.db.orm, async (tx, changes) => {
      const rows = await tx
        .update(computers)
        .set({
          instanceId: input.instanceId,
          ...(input.platform === null ? {} : { platform: input.platform }),
          ...(input.arch === null ? {} : { arch: input.arch }),
          lastSeenAt: at,
          updatedAt: at,
          ...(input.currentInstanceId === input.instanceId ? {} : { lastReportSeq: 0 }),
        })
        .where(
          and(
            eq(computers.id, input.computerId),
            isNull(computers.deletedAt),
            input.currentInstanceId === null
              ? isNull(computers.instanceId)
              : eq(computers.instanceId, input.currentInstanceId),
          ),
        )
        .returning({ id: computers.id })
      updated = rows.length
      if (updated === 0) return
      instanceChanged =
        input.currentInstanceId !== null && input.currentInstanceId !== input.instanceId
      if (!instanceChanged) return
      // 新 Daemon 实例接管：旧实例上的在途工作已中断，收口为 failed；
      // idle/turn_error/failed/ended/null 保留中心已确认状态。
      const interrupted = await tx
        .update(sessions)
        .set({ lastStatus: 'failed', lastStatusAt: at, updatedAt: at })
        .where(
          and(
            eq(sessions.computerId, input.computerId),
            eq(sessions.desiredState, 'active'),
            inArray(sessions.lastStatus, ['preparing', 'turn_running']),
          ),
        )
        .returning()
      for (const session of interrupted) recordSessionChange(changes, 'updated', session)
    })
    if (updated > 0) this.deps.computerReachability.notePersistedEvidence(input.computerId, at)
    if (updated > 0)
      queueMicrotask(() => {
        this.deps.enqueueComputer?.(input.computerId)
        // 只有真正发生了实例接管才按目标态恢复；同实例重连不重复 ensure。
        if (instanceChanged) this.deps.recoverComputer?.(input.computerId)
      })
    return updated > 0
  }

  /**
   * 就绪 probe 失败或连接已断开时回退注册 CAS：把 instanceId 与 lastReportSeq 恢复到本次注册前的值。
   * 条件更新（instanceId = 本次写入值），若已被别的注册改写则不动，避免覆盖更新的实例。
   */
  private async revertRegistration(input: {
    computerId: number
    instanceId: string
    previousInstanceId: string | null
    previousLastReportSeq: number
  }): Promise<void> {
    const at = this.now()
    await this.deps.committedChanges.transaction(this.deps.db.orm, async (tx) => {
      await tx
        .update(computers)
        .set({
          instanceId: input.previousInstanceId,
          lastReportSeq: input.previousLastReportSeq,
          updatedAt: at,
        })
        .where(
          and(
            eq(computers.id, input.computerId),
            isNull(computers.deletedAt),
            eq(computers.instanceId, input.instanceId),
          ),
        )
    })
  }

  private withTimeout<T>(promise: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('TunnelAuthTimeout')), this.authTimeoutMs)
      promise.then(
        (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        (error) => {
          clearTimeout(timer)
          reject(error)
        },
      )
    })
  }
}

function headerValue(req: IncomingMessage, name: string): string | null {
  const raw = req.headers[name]
  const value = Array.isArray(raw) ? raw[0] : raw
  const trimmed = value?.trim()
  return trimmed ? trimmed : null
}
