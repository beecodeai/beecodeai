import type { HttpClient } from '../http-transport.js'

/** 观测查询时间范围：滚动 24 小时 / 7 天 / 30 天。 */
export type PerformanceDays = 1 | 7 | 30

export type ProxyMode = 'direct' | 'http' | 'https' | 'socks' | 'unknown'
export type PerformanceEndpointClass =
  | 'anthropic.messages'
  | 'openai.chat'
  | 'openai.responses'
  | 'google.generative-ai'
  | 'other'
export type PerformanceOutcome =
  | 'completed'
  | 'httpError'
  | 'networkError'
  | 'timeout'
  | 'cancelled'
  | 'streamError'
  | 'contentFilter'
export type ResponseCompression = 'none' | 'gzip' | 'br' | 'deflate' | 'zstd' | 'other'

export interface PerformanceQuantiles {
  p50: number | null
  p95: number | null
  p99: number | null
  sampleCount: number
}

export interface PerformanceMetrics {
  firstOutput: PerformanceQuantiles
  requestTotal: PerformanceQuantiles
  requestBodySent: PerformanceQuantiles
  requestSize: PerformanceQuantiles
  inputTokens: PerformanceQuantiles
  thinkingTokens: PerformanceQuantiles
  visibleTokens: PerformanceQuantiles
  visibleTokensPerSecond: number | null
  thinkingShare: number | null
  cacheHitRate: number | null
}

export interface PerformanceTokenTotals {
  inputTokens: number
  outputTokens: number
  thinkingTokens: number | null
  visibleTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export interface PerformanceGroup {
  key: string
  providerId: number | null
  requestedModel: string | null
  runtimeType: string | null
  proxyMode: ProxyMode | null
  requests: number
  completed: number
  successRate: number | null
  firstModelEvent: PerformanceQuantiles
  metrics: PerformanceMetrics
  requestBytes: number
  responseBytes: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export interface PerformanceTrendBucket {
  bucketStart: number
  requests: number
  failures: number
  firstOutputP50: number | null
}

export interface PerformanceSummary {
  since: number
  until: number
  timezone: string
  totals: {
    requests: number
    completed: number
    successRate: number | null
    cancelled: number
    dropped: number
    /**
     * 语义不可观测的响应数（未知 content-encoding，或观测解压失败）。观测 fail-open，不阻断请求：
     * 未知编码的 outcome 由传输事实决定；corrupt 压缩体记 streamError/decompress_failed，会计入失败。
     */
    observeFailures: number
    /** 窗口内非模型调用（endpointClass=other）数；不计入上面统计。 */
    otherRequests: number
  }
  firstModelEvent: PerformanceQuantiles
  metrics: PerformanceMetrics
  tokens: PerformanceTokenTotals
  traffic: {
    requestBytes: number
    responseBytes: number
    requestHeaderBytes: number
    responseHeaderBytes: number
    averageRequestBytes: number | null
  }
  compression: Record<string, number>
  byModel: PerformanceGroup[]
  byRuntime: PerformanceGroup[]
  byProxy: PerformanceGroup[]
  /** 窗口内非完成结果分布（outcome + errorClass），按次数降序；含 cancelled（客户端中断）。 */
  problemBreakdown: PerformanceProblemItem[]
  trend: PerformanceTrendBucket[]
}

export interface PerformanceProblemItem {
  outcome: PerformanceOutcome
  errorClass: string | null
  count: number
}

export interface PerformanceRecord {
  id: number
  startedAt: number
  sessionId: number
  taskId: number | null
  agentId: number | null
  runtimeType: string
  providerId: number | null
  modelApi: string | null
  requestedModel: string | null
  responseModel: string | null
  endpointClass: PerformanceEndpointClass
  isStream: boolean | null
  upstreamHeadersMs: number | null
  firstBodyByteMs: number | null
  firstModelEventMs: number | null
  firstOutputEventMs: number | null
  generationMs: number | null
  totalMs: number | null
  streamGapMaxMs: number | null
  outcome: PerformanceOutcome
  httpStatus: number | null
  errorClass: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  reasoningTokens: number | null
  visibleOutputBytes: number
  requestBodySentMs: number | null
  requestBytes: number
  responseBytes: number
  requestHeaderBytes: number
  responseHeaderBytes: number
  responseCompression: ResponseCompression
  proxyMode: ProxyMode
  proxySource: string | null
  requestPath: string | null
  upstreamRequestId: string | null
  timezone: string
}

export interface PerformanceList {
  items: PerformanceRecord[]
  total: number
}

export interface PerformanceQueryParams {
  computerId: number
  since: number
  until: number
  sessionId?: number
  taskId?: number
  providerId?: number
  runtimeType?: string
  modelKey?: string
  proxyMode?: ProxyMode
  bucket?: 'hour' | 'day'
}

export interface PerformanceListParams extends PerformanceQueryParams {
  limit?: number
  offset?: number
  order?: 'recent' | 'impact'
  /** 只保留模型调用 endpoint；服务端过滤。 */
  modelOnly?: boolean
  /** 只保留非 completed（含 cancelled）；服务端过滤。 */
  problemOnly?: boolean
}

export class ModelPerformanceModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  summary(params: PerformanceQueryParams): Promise<PerformanceSummary> {
    return this.#http.post<PerformanceSummary>('modelPerformance/summary', { ...params }, 30_000)
  }

  list(params: PerformanceListParams): Promise<PerformanceList> {
    return this.#http.post<PerformanceList>('modelPerformance/list', { ...params }, 30_000)
  }
}
