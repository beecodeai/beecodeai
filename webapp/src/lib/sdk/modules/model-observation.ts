import type { HttpClient } from '../http-transport.js'

/** 观测查询时间范围：滚动 24 小时 / 7 天 / 30 天。 */
export type PerformanceDays = 1 | 7 | 30

export type ProxyMode = 'direct' | 'http' | 'https' | 'socks' | 'unknown'
export type ObservationEndpointClass = 'messages' | 'chatCompletions' | 'responses' | 'other'
export type ObservationOutcome =
  | 'completed'
  | 'httpError'
  | 'networkError'
  | 'timeout'
  | 'cancelled'
  | 'parseIncomplete'
export type ResponseCompression = 'none' | 'gzip' | 'br' | 'deflate' | 'zstd' | 'other'

export interface ObservationQuantiles {
  p50: number | null
  p95: number | null
  p99: number | null
  sampleCount: number
}

export interface ObservationGroup {
  key: string
  providerId: number | null
  requestedModel: string | null
  runtimeType: string | null
  proxyMode: ProxyMode | null
  requests: number
  completed: number
  successRate: number | null
  firstModelEvent: ObservationQuantiles
  tokensPerSecond: number | null
  requestBytes: number
  responseBytes: number
  cacheReadTokens: number
  outputTokens: number
}

export interface ObservationTrendBucket {
  bucketStart: number
  requests: number
  failures: number
  firstModelEventP95: number | null
}

export interface ObservationSummary {
  since: number
  until: number
  timezone: string
  totals: {
    requests: number
    completed: number
    successRate: number | null
    cancelled: number
    dropped: number
  }
  firstModelEvent: ObservationQuantiles
  outputSpeed: { tokensPerSecond: number | null; sampleCount: number }
  traffic: {
    requestBytes: number
    responseBytes: number
    requestHeaderBytes: number
    responseHeaderBytes: number
    averageRequestBytes: number | null
  }
  compression: Record<string, number>
  byModel: ObservationGroup[]
  byRuntime: ObservationGroup[]
  byProxy: ObservationGroup[]
  trend: ObservationTrendBucket[]
}

export interface ObservationRecord {
  observationId: string
  startedAt: number
  sessionId: number
  taskId: number | null
  agentId: number | null
  runtimeType: string
  providerId: number | null
  modelApi: string | null
  requestedModel: string | null
  responseModel: string | null
  endpointClass: ObservationEndpointClass
  isStream: boolean | null
  upstreamHeadersMs: number | null
  firstBodyByteMs: number | null
  firstModelEventMs: number | null
  generationMs: number | null
  totalMs: number | null
  streamGapMaxMs: number | null
  outcome: ObservationOutcome
  httpStatus: number | null
  errorClass: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  reasoningTokens: number | null
  requestBytes: number
  responseBytes: number
  requestHeaderBytes: number
  responseHeaderBytes: number
  responseCompression: ResponseCompression
  proxyMode: ProxyMode
  proxySource: string | null
  attemptIndex: number | null
  upstreamRequestId: string | null
  timezone: string
}

export interface ObservationList {
  items: ObservationRecord[]
  total: number
}

export interface ObservationQueryParams {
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

export interface ObservationListParams extends ObservationQueryParams {
  limit?: number
  offset?: number
  order?: 'recent' | 'impact'
}

export class ModelObservationModule {
  readonly #http: HttpClient

  constructor(http: HttpClient) {
    this.#http = http
  }

  summary(params: ObservationQueryParams): Promise<ObservationSummary> {
    return this.#http.post<ObservationSummary>('modelObservation/summary', { ...params }, 30_000)
  }

  list(params: ObservationListParams): Promise<ObservationList> {
    return this.#http.post<ObservationList>('modelObservation/list', { ...params }, 30_000)
  }
}
