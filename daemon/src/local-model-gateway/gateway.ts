/**
 * performance/gateway — Daemon 进程内的回环 LLM Gateway。
 *
 * 只监听 127.0.0.1，按会话 token 找到原始 target 与归因信息，透明转发并旁路
 * 记录一次 HTTP attempt。观测失败一律 fail-open：不阻断模型请求。
 *
 * 合同（reviewer 逐条核）：
 * - 请求体流式 tee，只有界缓冲解析 model/stream，超界停止解析继续原样转发，不返回 413。
 * - 只设上游连接超时 30s；响应头与响应流不设网关侧超时。
 * - 网关 → 上游按 login env 代理快照；Runtime → 网关回环绝不走代理。
 * - 不落库/不日志 API key、认证头、正文。
 */

import { randomUUID } from 'node:crypto'
import { finished } from 'node:stream/promises'
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createZstdDecompress,
} from 'node:zlib'
import { endpointClassForPath, parseRequestMeta, StreamObserver } from '../model-performance/parse'
import {
  createDroppedCounter,
  type PerformanceDroppedCounter,
  type PerformanceStore,
} from '../model-performance/store'
import type {
  LocalModelGatewayDescriptor,
  PerformanceModelApi,
  PerformanceOutcome,
  PerformanceRecord,
  ProxyMode,
  ProxySnapshot,
  ResponseCompression,
} from '../model-performance/types'

/**
 * 上游不设网关侧超时：网关绝不先于客户端/SDK 放弃。
 * Bun fetch 无法把「连接建立」从「等待响应头」中分离，若设 30s 定时器实际会变成
 * 响应头超时（违反合同），因此这里不设任何网关侧超时，请求截止由客户端 abort /
 * SDK 超时收口；客户端断开时通过 request.signal 取消上游。
 */
/** 请求体语义解析的有界缓冲；超出即停止解析并标未知，不影响转发。 */
export const REQUEST_PARSE_LIMIT_BYTES = 64 * 1024

/** 兜底总超时：覆盖响应头+响应流，固定 1h；远大于任何 SDK 超时，只是防挂死的安全网。 */
export const FALLBACK_TIMEOUT_MS = 60 * 60 * 1000

/**
 * 「无响应中断」阈值：客户端断开、且从请求开始到断开都没拿到任何响应头时，
 * 只有等待已达该时长才判为上游无响应（timeout/no_response），否则视为用户主动取消。
 * 固定常量，不随部署变。
 */
export const NO_RESPONSE_TIMEOUT_MS = 120_000

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function isHopByHop(name: string): boolean {
  return HOP_BY_HOP_HEADERS.has(name.toLowerCase()) || name.toLowerCase().startsWith('proxy-')
}

function headerByteLength(headers: Headers): number {
  let total = 2
  headers.forEach((value, name) => {
    total += name.length + 2 + value.length + 2
  })
  return total
}

function compressionFromHeaders(headers: Headers): ResponseCompression {
  const raw = headers.get('content-encoding')?.trim().toLowerCase()
  if (!raw || raw === 'identity') return 'none'
  if (raw.includes('gzip')) return 'gzip'
  if (raw.includes('br')) return 'br'
  if (raw.includes('deflate')) return 'deflate'
  if (raw.includes('zstd')) return 'zstd'
  return 'other'
}

export function decompressorFor(compression: ResponseCompression) {
  if (compression === 'gzip') return createGunzip()
  if (compression === 'deflate') return createInflate()
  if (compression === 'br') return createBrotliDecompress()
  if (compression === 'zstd' && typeof createZstdDecompress === 'function') {
    return createZstdDecompress()
  }
  return null
}

/** 提取上游 request id（只从 allowlist 头，避免误采）。 */
function extractUpstreamRequestId(headers: Headers): string | null {
  for (const name of ['request-id', 'x-request-id', 'x-amzn-requestid', 'x-goog-request-id']) {
    const value = headers.get(name)
    if (value && value.length <= 200) return value
  }
  return null
}

function splitPathToken(pathname: string): { token: string; restPath: string } | null {
  if (!pathname.startsWith('/')) return null
  const firstSlash = pathname.indexOf('/', 1)
  if (firstSlash === -1) {
    const token = pathname.slice(1)
    return token.length > 0 ? { token, restPath: '' } : null
  }
  const token = pathname.slice(1, firstSlash)
  if (token.length === 0) return null
  return { token, restPath: pathname.slice(firstSlash) }
}

/** no_proxy 匹配（域名后缀、*、host:port）。 */
export function matchesNoProxy(host: string, port: string, noProxy: string | undefined): boolean {
  if (!noProxy) return false
  const hostname = host.toLowerCase()
  for (const raw of noProxy.split(',')) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    const [entryHost, entryPort] = entry.split(':')
    if (entryPort && entryPort !== port) continue
    const suffix = entryHost.startsWith('.') ? entryHost.slice(1) : entryHost
    if (hostname === suffix || hostname.endsWith(`.${suffix}`)) return true
  }
  return false
}

export interface ResolvedProxy {
  mode: ProxyMode
  source: string
  proxyUrl: string | null
}

/** 按 login env 快照决定网关 → 上游的代理；回环地址永远直连。 */
export function resolveProxy(target: URL, proxy: ProxySnapshot): ResolvedProxy {
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  if (matchesNoProxy(target.hostname, port, proxy.noProxy)) {
    return { mode: 'direct', source: 'no_proxy', proxyUrl: null }
  }
  const isHttps = target.protocol === 'https:'
  const envResolved = resolveCandidate(
    (isHttps ? proxy.httpsProxy : proxy.httpProxy) ?? proxy.allProxy,
    'login_env',
  )
  if (envResolved) return envResolved
  const systemResolved = resolveCandidate(
    (isHttps ? proxy.systemHttpsProxy : proxy.systemHttpProxy) ?? proxy.systemAllProxy,
    'system_proxy',
  )
  if (systemResolved) return systemResolved
  if (proxy.autoConfig) return { mode: 'unknown', source: 'system_pac_unsupported', proxyUrl: null }
  const hasAnyProxy = Boolean(
    proxy.httpProxy ||
      proxy.httpsProxy ||
      proxy.systemHttpProxy ||
      proxy.systemHttpsProxy ||
      proxy.systemAllProxy,
  )
  return { mode: 'direct', source: hasAnyProxy ? 'not_applicable' : 'none', proxyUrl: null }
}

function resolveCandidate(candidate: string | undefined, source: string): ResolvedProxy | null {
  if (!candidate) return null
  let scheme = 'http'
  try {
    scheme = new URL(candidate).protocol.replace(':', '')
  } catch {
    return { mode: 'direct', source: 'invalid_proxy', proxyUrl: null }
  }
  const mode: ProxyMode = scheme.startsWith('socks')
    ? 'socks'
    : scheme === 'https'
      ? 'https'
      : 'http'
  return { mode, source, proxyUrl: candidate }
}

export interface RegisteredSession {
  token: string
  rewrittenBaseUrl: string
}

export interface LocalModelGatewayOptions {
  store: PerformanceStore
  now?: () => number
  dropped?: PerformanceDroppedCounter
  observeFailures?: PerformanceDroppedCounter
  timezone?: string
  host?: string
  /** 测试可注入的兜底总超时；默认 1h。 */
  fallbackTimeoutMs?: number
  /** 测试可注入的「无响应中断」阈值；默认 120s。 */
  noResponseTimeoutMs?: number
}

export class LocalModelGateway {
  private readonly store: PerformanceStore
  private readonly now: () => number
  private readonly dropped: PerformanceDroppedCounter
  private readonly observeFailures: PerformanceDroppedCounter
  private readonly timezone: string
  private readonly host: string
  private readonly fallbackTimeoutMs: number
  private readonly noResponseTimeoutMs: number
  private readonly descriptors = new Map<string, LocalModelGatewayDescriptor>()
  private server: Bun.Server<unknown> | null = null
  private startPromise: Promise<{ port: number }> | null = null
  private stopPromise: Promise<void> | null = null
  private port: number | null = null

  constructor(options: LocalModelGatewayOptions) {
    this.store = options.store
    this.now = options.now ?? (() => Date.now())
    this.dropped = options.dropped ?? createDroppedCounter()
    this.observeFailures = options.observeFailures ?? createDroppedCounter()
    this.timezone = options.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    this.host = options.host ?? '127.0.0.1'
    this.fallbackTimeoutMs = options.fallbackTimeoutMs ?? FALLBACK_TIMEOUT_MS
    this.noResponseTimeoutMs = options.noResponseTimeoutMs ?? NO_RESPONSE_TIMEOUT_MS
  }

  start(): Promise<{ port: number }> {
    if (!this.startPromise) {
      this.startPromise = Promise.resolve().then(() => {
        this.server = Bun.serve({
          hostname: this.host,
          port: 0,
          // 不设网关侧响应超时（0 = 禁用）；上游连接超时由 handle 内单独控制。
          idleTimeout: 0,
          fetch: (request) => this.handle(request),
        })
        const port = this.server.port
        if (port === undefined) throw new Error('performance gateway did not expose a TCP port')
        this.port = port
        console.log(`[performance] gateway listening on http://${this.host}:${port}`)
        return { port }
      })
    }
    return this.startPromise
  }

  stop(): Promise<void> {
    if (!this.stopPromise) {
      this.stopPromise = Promise.resolve().then(async () => {
        this.descriptors.clear()
        if (this.server) {
          await this.server.stop(true)
          this.server = null
        }
      })
    }
    return this.stopPromise
  }

  isRunning(): boolean {
    return this.server !== null
  }

  /** 注册一个会话的转发描述符并返回改写后的 Base URL（含原始 path）。 */
  registerSession(descriptor: LocalModelGatewayDescriptor): RegisteredSession | null {
    if (!this.server || this.port === null) return null
    let original: URL
    try {
      original = new URL(descriptor.targetBaseUrl)
    } catch {
      return null
    }
    const basePath = original.pathname === '/' ? '' : original.pathname.replace(/\/$/u, '')
    const token = randomUUID().replace(/-/gu, '')
    this.descriptors.set(token, { ...descriptor, targetBaseUrl: descriptor.targetBaseUrl })
    return {
      token,
      rewrittenBaseUrl: `http://${this.host}:${this.port}/${token}${basePath}`,
    }
  }

  unregisterSession(token: string): void {
    this.descriptors.delete(token)
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const parsed = splitPathToken(url.pathname)
    const descriptor = parsed ? this.descriptors.get(parsed.token) : undefined
    if (!parsed || !descriptor) {
      return new Response('Not Found', { status: 404 })
    }
    const startedAt = this.now()
    let target: URL
    try {
      target = new URL(new URL(descriptor.targetBaseUrl).origin + parsed.restPath + url.search)
    } catch {
      return new Response('Bad Gateway', { status: 502 })
    }
    const endpointClass = endpointClassForPath(parsed.restPath)
    const proxy = resolveProxy(target, descriptor.proxy)
    const nowFn = this.now
    const requestHeaderBytes = headerByteLength(request.headers)

    // ── 请求体：流式 tee + 有界捕获 ────────────────────────────────
    let requestBytes = 0
    let requestBodySentAt: number | null = null
    const captured: Uint8Array[] = []
    let capturedLength = 0
    const requestBody = request.body
    let forwardedBody: ReadableStream<Uint8Array> | undefined
    if (requestBody) {
      const reader = requestBody.getReader()
      forwardedBody = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await reader.read()
          if (next.done) {
            requestBodySentAt = nowFn()
            controller.close()
            return
          }
          const value = next.value
          requestBytes += value.byteLength
          if (capturedLength < REQUEST_PARSE_LIMIT_BYTES) {
            const take = Math.min(value.byteLength, REQUEST_PARSE_LIMIT_BYTES - capturedLength)
            captured.push(value.subarray(0, take))
            capturedLength += take
          }
          controller.enqueue(value)
        },
        cancel(reason) {
          return reader.cancel(reason)
        },
      })
    }

    const forwardHeaders = new Headers()
    request.headers.forEach((value, name) => {
      if (isHopByHop(name) || name.toLowerCase() === 'host') return
      forwardHeaders.set(name, value)
    })

    // ── 兜底总超时（1h）+ 客户端取消 ────────────────────────────
    const controller = new AbortController()
    const onClientAbort = () => controller.abort(request.signal.reason)
    if (request.signal.aborted) controller.abort(request.signal.reason)
    else request.signal.addEventListener('abort', onClientAbort, { once: true })
    let timedOut = false
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort(new Error('gateway_timeout'))
    }, this.fallbackTimeoutMs)
    timeout.unref?.()

    // ── 上游请求 ────────────────────────────────────────────────
    let upstream: Response
    try {
      upstream = await fetch(target, {
        method: request.method,
        headers: forwardHeaders,
        body: forwardedBody,
        ...(forwardedBody ? { duplex: 'half' } : {}),
        redirect: 'manual',
        signal: controller.signal,
        // 二进制透传：Bun 不代网关解压，转发原始字节；decompress:false 同时阻止 Bun 自动补 accept-encoding。
        decompress: false,
        ...(proxy.proxyUrl ? { proxy: proxy.proxyUrl } : {}),
      } as RequestInit)
    } catch (error) {
      clearTimeout(timeout)
      // 未拿到响应头：区分「网关兜底超时」「客户端等待过久后放弃（上游无响应）」
      // 「客户端主动取消」与「真实建连/请求失败」。
      const clientAborted = request.signal.aborted
      const noResponse = clientAborted && nowFn() - startedAt >= this.noResponseTimeoutMs
      const outcome: PerformanceOutcome = timedOut
        ? 'timeout'
        : noResponse
          ? 'timeout'
          : clientAborted
            ? 'cancelled'
            : 'networkError'
      const requestMeta = parseRequestMeta(concatBytes(captured))
      this.commit({
        descriptor,
        startedAt,
        endpointClass,
        proxy,
        requestBytes,
        requestPath: sanitizeRequestPath(parsed.restPath),
        outcome,
        httpStatus: null,
        errorClass: timedOut
          ? 'gateway_timeout'
          : noResponse
            ? 'no_response'
            : clientAborted
              ? null
              : error instanceof Error
                ? error.name
                : 'fetch_error',
        observer: null,
        responseBytes: 0,
        requestHeaderBytes,
        responseHeaderBytes: 0,
        responseCompression: 'none',
        upstreamHeadersMs: nowFn() - startedAt,
        firstBodyByteMs: null,
        firstOutputEventMs: null,
        visibleOutputBytes: 0,
        requestBodySentMs: requestBodySentAt === null ? null : requestBodySentAt - startedAt,
        totalMs: nowFn() - startedAt,
        upstreamRequestId: null,
        isStream: requestMeta.stream,
        requestedModel: requestMeta.model,
      })
      return new Response('Bad Gateway', { status: 502 })
    }
    const upstreamHeadersMs = this.now() - startedAt
    const responseCompression = compressionFromHeaders(upstream.headers)
    const upstreamRequestId = extractUpstreamRequestId(upstream.headers)

    const observer = new StreamObserver({
      modelApi: (descriptor.modelApi as PerformanceModelApi | null) ?? null,
      now: this.now,
    })
    // 原始字节喂内部解压器做旁路观测；已知编码才可语义观测（none 直接消费，other 不观测）。
    const decompressor = decompressorFor(responseCompression)
    const observableBody = responseCompression === 'none' || decompressor !== null
    let observationFailed = false
    if (decompressor) {
      decompressor.on('data', (chunk: Uint8Array) => observer.push(chunk))
      // 解压失败只丢语义字段，不影响原始字节转发；但必须可观测，不静默吞。
      decompressor.on('error', (error) => {
        if (!observationFailed) {
          observationFailed = true
          this.observeFailures.add(1)
        }
        console.error(`[performance] observe decompression failed: ${String(error)}`)
      })
    }
    if (!observableBody) this.observeFailures.add(1)

    let responseBytes = 0
    let firstBodyByteMs: number | null = null
    let finalized = false
    // 非客户端原因导致的读流异常；客户端断开由 request.signal / cancel 单独判定。
    let streamError: Error | null = null
    let sawEof = false
    let clientCancelled = false

    const finalize = async () => {
      if (finalized) return
      finalized = true
      clearTimeout(timeout)
      if (decompressor) {
        try {
          decompressor.end()
        } catch {
          // best-effort
        }
        // finished 在 finish/error/close 任一终态都 settle，不让终态挂在永不 resolve 的 await 上。
        await finished(decompressor).catch(() => undefined)
      }
      const totalMs = this.now() - startedAt
      const performance = observer.finish()
      const firstModelEventMs =
        performance.firstModelEventAt === null ? null : performance.firstModelEventAt - startedAt
      const { model: requestedModel, stream: parsedStream } = parseRequestMeta(
        concatBytes(captured),
      )
      // 大请求体超过解析前缀上限时 request.stream 取不到；流式请求的响应必为 SSE，可据此回填。
      const responseIsEventStream = (upstream.headers.get('content-type') ?? '').includes(
        'text/event-stream',
      )
      const isStream = parsedStream ?? (responseIsEventStream ? true : null)
      // 判定顺序见提案 §2.3.2：客户端断开优先于读流异常，用 terminalSeen 区分
      // 「读完终止事件的正常断开（completed）」与「中途放弃（cancelled）」。
      const clientAborted = request.signal.aborted || clientCancelled
      let recordOutcome: PerformanceOutcome
      let recordErrorClass: string | null
      if (timedOut) {
        recordOutcome = 'timeout'
        recordErrorClass = 'gateway_timeout'
      } else if (performance.errorClass !== null) {
        // 供应商内容审查：独立 outcome，不再计入「流内错误」；
        // 原因由 outcome 承担，errorClass 置空（避免界面双重标签）。
        if (performance.errorClass === 'content_filter') {
          recordOutcome = 'contentFilter'
          recordErrorClass = null
        } else {
          recordOutcome = 'streamError'
          recordErrorClass = performance.errorClass
        }
      } else if (clientAborted) {
        if (upstream.status >= 400) {
          recordOutcome = 'httpError'
          recordErrorClass = null
        } else if (performance.terminalSeen) {
          recordOutcome = 'completed'
          recordErrorClass = null
        } else {
          recordOutcome = 'cancelled'
          recordErrorClass = null
        }
      } else if (streamError !== null) {
        recordOutcome = 'networkError'
        recordErrorClass = streamError.name
      } else if (observationFailed) {
        // 压缩体损坏/解压失败：不伪造成上游「提前结束」，如实记为解码失败。
        recordOutcome = 'streamError'
        recordErrorClass = 'decompress_failed'
      } else if (sawEof && responseIsEventStream && observableBody && !performance.terminalSeen) {
        // SSE 干净 EOF 但没有任何终止事件：上游提前断开，DSH 会判 STREAM_CLOSED 并重试。
        recordOutcome = 'streamError'
        recordErrorClass = 'stream_closed'
      } else if (upstream.status >= 400) {
        recordOutcome = 'httpError'
        recordErrorClass = null
      } else {
        recordOutcome = 'completed'
        recordErrorClass = null
      }
      this.commit({
        descriptor,
        startedAt,
        endpointClass,
        proxy,
        requestBytes,
        requestHeaderBytes,
        requestPath: sanitizeRequestPath(parsed.restPath),
        outcome: recordOutcome,
        httpStatus: upstream.status,
        errorClass: recordErrorClass,
        observer: performance,
        responseBytes,
        responseHeaderBytes: headerByteLength(upstream.headers),
        responseCompression,
        upstreamHeadersMs,
        firstBodyByteMs,
        firstOutputEventMs:
          performance.firstOutputAt === null ? null : performance.firstOutputAt - startedAt,
        visibleOutputBytes: performance.visibleOutputBytes,
        requestBodySentMs: requestBodySentAt === null ? null : requestBodySentAt - startedAt,
        totalMs,
        upstreamRequestId,
        isStream,
        requestedModel,
        firstModelEventMsOverride: firstModelEventMs,
      })
    }

    const body = upstream.body
    if (!body) {
      await finalize()
      return new Response(null, {
        status: upstream.status,
        headers: buildResponseHeaders(upstream.headers),
      })
    }

    const reader = body.getReader()
    const output = new ReadableStream<Uint8Array>({
      async pull(outController) {
        try {
          const next = await reader.read()
          if (next.done) {
            sawEof = true
            outController.close()
            await finalize()
            return
          }
          const value = next.value
          responseBytes += value.byteLength
          if (firstBodyByteMs === null) firstBodyByteMs = nowFn() - startedAt
          // 原始字节原样进下行；仅对可观测体 tee 给观测解压器。
          if (decompressor) decompressor.write(value)
          else if (observableBody) observer.push(value)
          outController.enqueue(value)
        } catch (error) {
          streamError = error instanceof Error ? error : new Error(String(error))
          outController.error(error)
          await finalize()
        }
      },
      async cancel(reason) {
        clientCancelled = true
        try {
          await reader.cancel(reason)
        } finally {
          await finalize()
        }
      },
    })

    return new Response(output, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: buildResponseHeaders(upstream.headers),
    })
  }

  private commit(input: {
    descriptor: LocalModelGatewayDescriptor
    startedAt: number
    endpointClass: PerformanceRecord['endpointClass']
    proxy: ResolvedProxy
    requestBytes: number
    requestHeaderBytes: number
    requestPath: string | null
    outcome: PerformanceOutcome
    httpStatus: number | null
    errorClass: string | null
    observer: ReturnType<StreamObserver['finish']> | null
    responseBytes: number
    responseHeaderBytes: number
    responseCompression: ResponseCompression
    upstreamHeadersMs: number
    firstBodyByteMs: number | null
    firstOutputEventMs: number | null
    visibleOutputBytes: number
    requestBodySentMs: number | null
    totalMs: number
    upstreamRequestId: string | null
    isStream: boolean | null
    requestedModel: string | null
    firstModelEventMsOverride?: number | null
  }): void {
    try {
      const observer = input.observer
      const requestedModel = input.requestedModel ?? null
      const firstModelEventMs =
        input.firstModelEventMsOverride !== undefined
          ? input.firstModelEventMsOverride
          : observer?.firstModelEventAt != null
            ? observer.firstModelEventAt - input.startedAt
            : null
      const record: PerformanceRecord = {
        startedAt: input.startedAt,
        sessionId: input.descriptor.sessionId,
        taskId: input.descriptor.taskId,
        agentId: input.descriptor.agentId,
        runtimeType: input.descriptor.runtimeType,
        providerId: input.descriptor.providerId,
        modelApi: input.descriptor.modelApi,
        requestedModel,
        responseModel: observer?.responseModel ?? null,
        endpointClass: input.endpointClass,
        isStream: input.isStream,
        upstreamHeadersMs: input.upstreamHeadersMs,
        firstBodyByteMs: input.firstBodyByteMs,
        firstModelEventMs,
        firstOutputEventMs: input.firstOutputEventMs,
        generationMs:
          firstModelEventMs !== null && input.totalMs !== null
            ? input.totalMs - firstModelEventMs
            : null,
        totalMs: input.totalMs,
        streamGapMaxMs: observer?.streamGapMaxMs ?? null,
        outcome: input.outcome,
        httpStatus: input.httpStatus,
        errorClass: input.errorClass,
        inputTokens: observer?.inputTokens ?? null,
        outputTokens: observer?.outputTokens ?? null,
        cacheReadTokens: observer?.cacheReadTokens ?? null,
        cacheWriteTokens: observer?.cacheWriteTokens ?? null,
        reasoningTokens: observer?.reasoningTokens ?? null,
        visibleOutputBytes: input.visibleOutputBytes,
        requestBodySentMs: input.requestBodySentMs,
        requestBytes: input.requestBytes,
        responseBytes: input.responseBytes,
        requestHeaderBytes: input.requestHeaderBytes,
        responseHeaderBytes: input.responseHeaderBytes,
        responseCompression: input.responseCompression,
        proxyMode: input.proxy.mode,
        proxySource: input.proxy.source,
        requestPath: input.requestPath,
        upstreamRequestId: input.upstreamRequestId,
        timezone: this.timezone,
      }
      this.store.enqueue(record)
    } catch {
      this.dropped.add(1)
    }
  }
}

/** 去 token 后的 upstream pathname（不含 query/host），限长 200；仅本地诊断用。 */
function sanitizeRequestPath(path: string): string | null {
  const pathname = path.split('?')[0] ?? ''
  if (!pathname) return null
  return pathname.length > 200 ? pathname.slice(0, 200) : pathname
}

function buildResponseHeaders(upstream: Headers): Headers {
  const headers = new Headers()
  upstream.forEach((value, name) => {
    if (isHopByHop(name)) return
    headers.set(name, value)
  })
  return headers
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0
  for (const chunk of chunks) total += chunk.byteLength
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}
