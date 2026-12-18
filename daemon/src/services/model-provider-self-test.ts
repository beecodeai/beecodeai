import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { parseModelWithContextWindow } from './model-utils'

const SELF_TEST_TIMEOUT_MS = 25_000
const MAX_REPLY_LENGTH = 1_000
const MAX_ERROR_MESSAGE_LENGTH = 2_000
const MAX_RAW_RESPONSE_LENGTH = 4_000
const MAX_UPSTREAM_BODY_BYTES = 1024 * 1024
const SELF_TEST_PROMPT = '请只回复：收到'

type ModelApi = 'anthropic.messages' | 'openai.chat' | 'openai.responses' | 'google.generative-ai'

export interface ProviderSelfTestConfig {
  apiKey: string
  anthropicUrl: string | null
  openaiUrl: string | null
  geminiUrl?: string | null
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
    httpStatus?: number
    rawResponse?: string
  }
}

/** 上游 body 超过硬顶：显式失败，不静默截断成成功。 */
class UpstreamBodyTooLargeError extends Error {
  readonly selfTestCode = 'SelfTestResponseTooLarge'
  constructor() {
    super(`上游响应超过 ${MAX_UPSTREAM_BODY_BYTES / (1024 * 1024)} MiB 上限，已中止`)
  }
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit)}…（已截断）` : value
}

function redactSecret(value: string, secret: string): string {
  return secret ? value.replaceAll(secret, '[REDACTED]') : value
}

function errorCode(error: unknown): string {
  if (!(error instanceof Error)) return 'UnknownError'
  return error.constructor.name || error.name || 'Error'
}

/** SDK 会把自定义 fetch 的抛错包成 APIConnectionError；沿 cause 链找回 self-test 自己的错误。 */
function selfTestRootError(error: unknown): (Error & { selfTestCode: string }) | undefined {
  let current: unknown = error
  const seen = new Set<unknown>()
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    if (typeof (current as { selfTestCode?: unknown }).selfTestCode === 'string')
      return current as Error & { selfTestCode: string }
    current = (current as { cause?: unknown }).cause
  }
  return undefined
}

function errorDetail(error: unknown, apiKey: string, rawResponse?: string) {
  const root = selfTestRootError(error)
  const sdkError = error as { status?: unknown; message?: unknown }
  const source =
    root?.message ??
    (typeof sdkError.message === 'string' ? sdkError.message : String(error ?? 'Unknown error'))
  return {
    code: root?.selfTestCode ?? errorCode(error),
    message: truncate(redactSecret(source, apiKey), MAX_ERROR_MESSAGE_LENGTH),
    ...(typeof sdkError.status === 'number' ? { httpStatus: sdkError.status } : {}),
    ...(rawResponse !== undefined
      ? { rawResponse: truncate(redactSecret(rawResponse, apiKey), MAX_RAW_RESPONSE_LENGTH) }
      : {}),
  }
}

/**
 * 读上游 body 到 1 MiB 硬顶，并把封顶后的 body 重建成新的 Response 交给 SDK。
 * 只读 clone 挡不住 SDK 再读一遍原 response，所以这里替换返回对象。
 */
async function cappedResponse(
  response: Response,
  onResponse: (rawResponse: string) => void,
): Promise<Response> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > MAX_UPSTREAM_BODY_BYTES)
    throw new UpstreamBodyTooLargeError()
  const reader = response.body?.getReader()
  if (!reader) return response
  const chunks: Uint8Array[] = []
  let received = 0
  for (;;) {
    const next = await reader.read()
    if (next.done) break
    received += next.value.byteLength
    if (received > MAX_UPSTREAM_BODY_BYTES) {
      await reader.cancel()
      throw new UpstreamBodyTooLargeError()
    }
    chunks.push(next.value)
  }
  const bytes = Buffer.concat(chunks)
  onResponse(bytes.toString('utf8'))
  const headers = new Headers()
  const contentType = response.headers.get('content-type')
  if (contentType) headers.set('content-type', contentType)
  return new Response(bytes, {
    status: response.status,
    statusText: response.statusText,
    headers,
  })
}

function observingFetch(onResponse: (rawResponse: string) => void): typeof fetch {
  const guarded = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    cappedResponse(await fetch(input, init), onResponse)
  // SDK 只按 fetch 语义调用；Bun 的 typeof fetch 额外声明 preconnect，这里用不到。
  return guarded as typeof fetch
}

function geminiGenerateContentUrl(baseUrl: string, modelId: string): string {
  const base = baseUrl.replace(/\/+$/u, '')
  const versioned = /\/v1(?:beta)?$/u.test(base) ? base : `${base}/v1beta`
  return `${versioned}/models/${encodeURIComponent(modelId)}:generateContent`
}

function geminiErrorMessage(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } }
    if (typeof parsed.error?.message === 'string') return parsed.error.message
  } catch {
    // Non-JSON error body: fall back to the raw text below.
  }
  return truncate(body, 300)
}

async function requestGeminiReply(
  baseUrl: string,
  apiKey: string,
  modelId: string,
  signal: AbortSignal,
  onResponse: (rawResponse: string) => void,
): Promise<string | undefined> {
  const requestFetch = observingFetch(onResponse)
  const response = await requestFetch(geminiGenerateContentUrl(baseUrl, modelId), {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: SELF_TEST_PROMPT }] }],
      generationConfig: { maxOutputTokens: 4000 },
    }),
    signal,
  })
  const body = await response.text()
  if (!response.ok) {
    const error = new Error(
      `Gemini API 返回 HTTP ${response.status}: ${geminiErrorMessage(body)}`,
    ) as Error & { status: number }
    error.status = response.status
    throw error
  }
  const parsed = JSON.parse(body) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: unknown; thought?: unknown }> }
    }>
  }
  const parts = parsed.candidates?.[0]?.content?.parts
  if (!Array.isArray(parts)) return undefined
  return parts
    .filter(
      (part): part is { text: string; thought?: unknown } =>
        part?.thought !== true && typeof part?.text === 'string',
    )
    .map((part) => part.text)
    .join('')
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
  if (modelApi === 'google.generative-ai') {
    return requestGeminiReply(baseUrl, apiKey, modelId, signal, onResponse)
  }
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

export interface ProviderSelfTestOptions {
  timeoutMs?: number
  /** 仅用于服务端日志关联；不传则不打印失败日志。 */
  requestId?: string
}

export async function selfTestModelProvider(
  config: ProviderSelfTestConfig,
  options: ProviderSelfTestOptions = {},
): Promise<{ results: ProviderSelfTestResult[] }> {
  const parsedModel = parseModelWithContextWindow(config.modelId)
  const modelId = parsedModel?.clean ?? config.modelId.trim()
  const targets: Array<{ modelApi: ModelApi; baseUrl: string }> = []
  if (config.anthropicUrl)
    targets.push({ modelApi: 'anthropic.messages', baseUrl: config.anthropicUrl })
  if (config.openaiUrl) targets.push({ modelApi: 'openai.chat', baseUrl: config.openaiUrl })
  if (config.openaiUrl && config.isSupportResponsesApi)
    targets.push({ modelApi: 'openai.responses', baseUrl: config.openaiUrl })
  if (config.geminiUrl)
    targets.push({ modelApi: 'google.generative-ai', baseUrl: config.geminiUrl })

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
      // 完整堆栈只进服务端日志（带 requestId）；响应里只回 code/message/httpStatus/rawResponse。
      if (options.requestId)
        console.warn('[providerSelfTest] failed', {
          requestId: options.requestId,
          modelApi: target.modelApi,
          error: error instanceof Error ? (error.stack ?? error.message) : String(error),
        })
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
