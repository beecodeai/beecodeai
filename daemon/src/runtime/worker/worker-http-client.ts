import { z } from 'zod'
import { RpcError } from '../../rpc'

const PromptResultSchema = z.discriminatedUnion('disposition', [
  z.object({ disposition: z.literal('accepted') }).strict(),
  z
    .object({
      disposition: z.literal('dropped'),
      reason: z.enum(['session-closing', 'session-dead']),
    })
    .strict(),
  z.object({ disposition: z.literal('failed'), reason: z.string() }).strict(),
])

const ContextUsageSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('available'),
      level: z.enum(['full', 'basic']),
      usage: z
        .object({ totalTokens: z.number(), maxTokens: z.number(), percentage: z.number() })
        .passthrough(),
    })
    .strict(),
  z
    .object({
      status: z.literal('unavailable'),
      reason: z.enum(['sdk_not_supported', 'no_data']),
      message: z.string(),
      detail: z.string().optional(),
    })
    .strict(),
])

const RuntimeFactSchema = <T extends z.ZodType>(value: T) =>
  z.discriminatedUnion('status', [
    z
      .object({
        status: z.literal('available'),
        value,
        source: z.string(),
        observedAt: z.number(),
      })
      .strict(),
    z
      .object({
        status: z.literal('unavailable'),
        reason: z.enum(['sdk_not_supported', 'no_data']),
        message: z.string(),
      })
      .strict(),
  ])

const RuntimeInfoSchema = z
  .object({
    runtime: z.string(),
    context: RuntimeFactSchema(
      z
        .object({
          contextWindow: z.number().nonnegative(),
          tokensUsed: z.number().nonnegative(),
          tokensLeft: z.number().nonnegative(),
          usagePercent: z.number().min(0).max(100),
        })
        .strict(),
    ),
    model: RuntimeFactSchema(z.string()),
    reasoningEffort: RuntimeFactSchema(z.string()),
  })
  .strict()

const CloseResultSchema = z.object({ committedThrough: z.number().int().nonnegative() }).strict()
const WorkerErrorSchema = z
  .object({ code: z.string().min(1), message: z.string(), data: z.unknown().optional() })
  .strict()

export type WorkerControlPath =
  | '/api/worker/input'
  | '/api/worker/interrupt'
  | '/api/worker/contextUsage'
  | '/api/worker/runtimeInfo'
  | '/api/worker/close'

const WORKER_CONTROL_PATHS: ReadonlySet<string> = new Set<WorkerControlPath>([
  '/api/worker/input',
  '/api/worker/interrupt',
  '/api/worker/contextUsage',
  '/api/worker/runtimeInfo',
  '/api/worker/close',
])

export interface WorkerHttpClientOptions {
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

/** Strict daemon-side client for the loopback-only Worker control protocol. */
export class WorkerHttpClient {
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(
    private readonly baseUrl: string,
    options: WorkerHttpClientOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch
    // 必须大于「DSH 请求预算 x 2 + 关闭收尾」：close 最坏 = 等 in-flight prompt(3s)
    // + turn drain(3s) + shutdown(3s) + SIGTERM/SIGKILL 各 2s = 13s，16 秒留 3 秒余量。
    // 否则会先撞传输超时，把 runtime 的真实报错盖成一句笼统超时。
    this.timeoutMs = options.timeoutMs ?? 16_000
  }

  async request(
    path: WorkerControlPath,
    body?: unknown,
    callerSignal?: AbortSignal,
  ): Promise<unknown> {
    if (!WORKER_CONTROL_PATHS.has(path)) {
      throw new Error(`unsupported worker path: ${path}`)
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs)
    const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
    const text = await response.text()
    if (!response.ok) {
      try {
        const failure = WorkerErrorSchema.parse(JSON.parse(text))
        throw new RpcError(failure.code, failure.message, failure.data)
      } catch (error) {
        if (error instanceof RpcError) throw error
      }
      throw new Error(`worker ${path} failed with HTTP ${response.status}: ${text}`)
    }
    let parsed: unknown
    try {
      parsed = text === '' ? null : JSON.parse(text)
    } catch {
      throw new Error(`invalid worker response for ${path}: response is not JSON`)
    }
    try {
      if (path === '/api/worker/input') return PromptResultSchema.parse(parsed)
      if (path === '/api/worker/contextUsage') return ContextUsageSchema.parse(parsed)
      if (path === '/api/worker/runtimeInfo') return RuntimeInfoSchema.parse(parsed)
      if (path === '/api/worker/interrupt') return z.null().parse(parsed)
      if (path === '/api/worker/close') return CloseResultSchema.parse(parsed)
      const exhaustive: never = path
      throw new Error(`unsupported worker path: ${exhaustive}`)
    } catch (error) {
      throw new Error(
        `invalid worker response for ${path}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
}
