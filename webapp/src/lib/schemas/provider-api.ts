/**
 * Model Provider 类型 — Server RPC API 的 Provider 响应
 */

export interface ProviderResponse {
  id: number
  name: string
  /** 归属用户；旧 Server 可能不返回。 */
  ownerUserId?: number
  ownerName?: string | null
  modelApis: ModelApi[]
  /** 该 Provider 是否经本机模型网关；旧 Server 可能不返回，缺省按 false。 */
  localGatewayEnabled?: boolean
  models: Array<{ id: string }>
  order: number | null
  createdAt: number
  updatedAt: number
}

export type ModelApi = 'anthropic.messages' | 'openai.chat' | 'openai.responses'

export interface ProviderDetailResponse extends ProviderResponse {
  anthropicUrl: string | null
  openaiUrl: string | null
  isSupportResponsesApi: boolean
  hasApiKey: boolean
}

/** 唯一明文入口 modelProvider/reveal 的响应。 */
export interface ProviderRevealResponse {
  id: number
  apiKey: string
  hasApiKey: boolean
  updatedAt: number
}

export interface CreateProviderParams {
  name: string
  apiKey: string
  anthropicUrl?: string | null
  openaiUrl?: string | null
  isSupportResponsesApi?: boolean
  localGatewayEnabled?: boolean
  models: Array<{ id: string }>
  order?: number | null
}

export interface UpdateProviderParams {
  id: number
  name?: string
  apiKey?: string
  anthropicUrl?: string | null
  openaiUrl?: string | null
  isSupportResponsesApi?: boolean
  localGatewayEnabled?: boolean
  models?: Array<{ id: string }>
  order?: number | null
}

export interface DeleteProviderParams {
  id: number
}
