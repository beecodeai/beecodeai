/**
 * performance/types — 模型请求观测的领域类型。
 *
 * 一行 = 对自配 Provider 的一次 HTTP attempt（不合并 SDK 自动重试）。
 * 只存性能与结果元数据：不存正文、密钥、认证头、完整 URL、代理地址。
 */

export type PerformanceModelApi = 'anthropic.messages' | 'openai.chat' | 'openai.responses'

export type EndpointClass = 'anthropic.messages' | 'openai.chat' | 'openai.responses' | 'other'

export type PerformanceOutcome =
  | 'completed'
  | 'httpError'
  | 'networkError'
  | 'timeout'
  | 'cancelled'
  | 'streamError'
  | 'contentFilter'

export type ProxyMode = 'direct' | 'http' | 'https' | 'socks' | 'unknown'

export type ResponseCompression = 'none' | 'gzip' | 'br' | 'deflate' | 'zstd' | 'other'

/** Runtime login env + 系统级的代理快照；只驻留内存，不落库、不对外返回。 */
export interface ProxySnapshot {
  httpProxy?: string
  httpsProxy?: string
  allProxy?: string
  noProxy?: string
  /** 系统级静态代理（env 未配置时的兜底）。 */
  systemHttpProxy?: string
  systemHttpsProxy?: string
  systemAllProxy?: string
  /** 系统配置了 PAC/自动代理；当前不支持，用于显式标注而非静默直连。 */
  autoConfig?: boolean
}

/** 会话启动时注册到网关的转发描述符；token 承担归因与路由。 */
export interface LocalModelGatewayDescriptor {
  targetBaseUrl: string
  sessionId: number
  taskId: number
  agentId: number
  runtimeType: string
  providerId: number | null
  modelApi: string | null
  proxy: ProxySnapshot
}

/** 落库的一条观测记录。 */
export interface PerformanceRecord {
  /** 本地自增主键；写入前未知（由 SQLite 分配），读取时必有。 */
  id?: number
  startedAt: number
  sessionId: number
  taskId: number | null
  agentId: number | null
  runtimeType: string
  providerId: number | null
  modelApi: string | null
  requestedModel: string | null
  responseModel: string | null
  endpointClass: EndpointClass
  isStream: boolean | null
  upstreamHeadersMs: number | null
  firstBodyByteMs: number | null
  firstModelEventMs: number | null
  /** 首个可见输出（text/tool 入参，不含 thinking）相对请求开始的时间。 */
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
  /** 可见输出（text/tool 入参）的 UTF-8 字节数，用于无 reasoning 拆分时估算可见 tokens。 */
  visibleOutputBytes: number
  /** 请求体交给上游 fetch 的时间（本地发出下限），无 body 为 null。 */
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

export interface PerformanceQuery {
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

export interface PerformanceListQuery extends PerformanceQuery {
  limit: number
  offset?: number
  order?: 'recent' | 'impact'
  /** 只保留模型调用 endpoint（anthropic.messages/openai.chat/openai.responses）。 */
  modelOnly?: boolean
  /** 只保留 outcome <> 'completed'（含 cancelled）。 */
  problemOnly?: boolean
}
