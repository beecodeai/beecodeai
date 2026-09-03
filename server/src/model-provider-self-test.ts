import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import type { ModelApi } from './model-config.js'
import { parseModelWithContextWindow } from './model-utils.js'

const SELF_TEST_TIMEOUT_MS = 25_000
const MAX_REPLY_LENGTH = 1_000
const SELF_TEST_PROMPT = '请只回复：收到'

export interface ProviderSelfTestConfig {
  apiKey: string
  anthropicUrl: string | null
  openaiUrl: string | null
  isSupportResponsesApi: boolean
  modelId: string
}

export interface ProviderSelfTestResult {
  modelApi: ModelApi
  modelId: string
  status: 'success' | 'failed'
  latencyMs: number
  reply?: string
  error?: {
    code: string
    message: string
    stack?: string
    httpStatus?: number
    rawResponse?: string
  }
}

function redactSecret(value: string, secret: string): string {
  return secret ? value.replaceAll(secret, '[REDACTED]') : value
}

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError'
  return error.constructor.name || error.name || 'Error'
}

function errorDetail(error: unknown, apiKey: string, rawResponse?: string) {
  const sdkError = error as { status?: unknown; message?: unknown; stack?: unknown }
  const message =
    typeof sdkError.message === 'string' ? sdkError.message : String(error ?? 'Unknown error')
  return {
    code: errorCode(error),
    message: redactSecret(message, apiKey),
    ...(typeof sdkError.stack === 'string' ? { stack: redactSecret(sdkError.stack, apiKey) } : {}),
    ...(typeof sdkError.status === 'number' ? { httpStatus: sdkError.status } : {}),
    ...(rawResponse !== undefined ? { rawResponse: redactSecret(rawResponse, apiKey) } : {}),
  }
}

function observingFetch(onResponse: (rawResponse: string) => void): typeof fetch {
  return async (input, init) => {
    const response = await fetch(input, init)
    onResponse(await response.clone().text())
    return response
  }
}

async function requestReply(
  modelApi: ModelApi,
  baseUrl: string,
  apiKey: string,
  modelId: string,
  signal: AbortSignal,
  timeoutMs: number,
  onResponse: (rawResponse: string) => void,
): Promise<string | undefined> {
  if (modelApi === 'anthropic.messages') {
    const client = new Anthropic({
      apiKey,
      baseURL: baseUrl,
      timeout: timeoutMs,
      maxRetries: 0,
      fetch: observingFetch(onResponse),
    })
    const response = await client.messages.create(
      {
        model: modelId,
        max_tokens: 4000,
        messages: [{ role: 'user', content: SELF_TEST_PROMPT }],
      },
      { signal },
    )
    if (!Array.isArray(response.content)) return undefined
    return response.content.find((block) => block.type === 'text')?.text
  }

  const client = new OpenAI({
    apiKey,
    baseURL: baseUrl,
    timeout: timeoutMs,
    maxRetries: 0,
    fetch: observingFetch(onResponse),
  })
  if (modelApi === 'openai.responses') {
    const response = await client.responses.create(
      { model: modelId, input: SELF_TEST_PROMPT, max_output_tokens: 4000 },
      { signal },
    )
    return response.output_text || undefined
  }

  const response = await client.chat.completions.create(
    {
      model: modelId,
      max_tokens: 4000,
      messages: [{ role: 'user', content: SELF_TEST_PROMPT }],
    },
    { signal },
  )
  if (!Array.isArray(response.choices) || !response.choices[0]) return undefined
  return response.choices[0].message?.content ?? undefined
}

export async function selfTestModelProvider(
  config: ProviderSelfTestConfig,
  options: { timeoutMs?: number } = {},
): Promise<{ results: ProviderSelfTestResult[] }> {
  const parsedModel = parseModelWithContextWindow(config.modelId)
  const modelId = parsedModel?.clean ?? config.modelId.trim()
  const targets: Array<{ modelApi: ModelApi; baseUrl: string }> = []
  if (config.anthropicUrl)
    targets.push({ modelApi: 'anthropic.messages', baseUrl: config.anthropicUrl })
  if (config.openaiUrl) targets.push({ modelApi: 'openai.chat', baseUrl: config.openaiUrl })
  if (config.openaiUrl && config.isSupportResponsesApi)
    targets.push({ modelApi: 'openai.responses', baseUrl: config.openaiUrl })

  const timeoutMs = options.timeoutMs ?? SELF_TEST_TIMEOUT_MS
  const deadline = Date.now() + timeoutMs
  const signal = AbortSignal.timeout(timeoutMs)
  const results: ProviderSelfTestResult[] = []

  for (const target of targets) {
    const startedAt = Date.now()
    let rawResponse: string | undefined
    try {
      const reply = await requestReply(
        target.modelApi,
        target.baseUrl,
        config.apiKey,
        modelId,
        signal,
        Math.max(1, deadline - Date.now()),
        (raw) => {
          rawResponse = raw
        },
      )
      if (!reply?.trim()) throw new Error('上游响应中没有可用的文本回复')
      results.push({
        modelApi: target.modelApi,
        modelId,
        status: 'success',
        latencyMs: Date.now() - startedAt,
        reply: redactSecret(reply.trim().slice(0, MAX_REPLY_LENGTH), config.apiKey),
      })
    } catch (error) {
      results.push({
        modelApi: target.modelApi,
        modelId,
        status: 'failed',
        latencyMs: Date.now() - startedAt,
        error: errorDetail(error, config.apiKey, rawResponse),
      })
    }
  }

  return { results }
}
