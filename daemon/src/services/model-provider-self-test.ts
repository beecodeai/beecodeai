import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { parseModelWithContextWindow } from './model-utils'

const SELF_TEST_TIMEOUT_MS = 25_000
const MAX_REPLY_LENGTH = 1_000
const MAX_ERROR_LENGTH = 1_000
const SELF_TEST_PROMPT = '请只回复：收到'

export type SelfTestProtocol = 'anthropic' | 'openai'

export interface ProviderSelfTestResult {
  protocol: SelfTestProtocol
  model: string | null
  status: 'success' | 'failed' | 'skipped'
  latency_ms: number
  reply?: string
  error?: {
    code:
      | 'IncompleteConfig'
      | 'InvalidBaseUrl'
      | 'Timeout'
      | 'NetworkError'
      | 'UpstreamError'
      | 'InvalidResponse'
    message: string
    http_status?: number
  }
}

interface ProtocolConfig {
  protocol: SelfTestProtocol
  baseUrlKey: string
  apiKeyKey: string
  modelKey: string
}

const PROTOCOL_CONFIGS: ProtocolConfig[] = [
  {
    protocol: 'anthropic',
    baseUrlKey: 'ANTHROPIC_BASE_URL',
    apiKeyKey: 'ANTHROPIC_AUTH_TOKEN',
    modelKey: 'ANTHROPIC_MODEL',
  },
  {
    protocol: 'openai',
    baseUrlKey: 'OPENAI_BASE_URL',
    apiKeyKey: 'OPENAI_API_KEY',
    modelKey: 'OPENAI_MODEL',
  },
]

function truncate(value: string, limit: number): string {
  return value.slice(0, limit)
}

function redact(value: string, secrets: string[]): string {
  let result = value
  for (const secret of secrets) if (secret) result = result.replaceAll(secret, '[REDACTED]')
  return truncate(result.replace(/Bearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]'), MAX_ERROR_LENGTH)
}

function validBaseUrl(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl)
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

function requestUrl(baseUrl: string, path: string): string {
  return baseUrl.endsWith('/') ? `${baseUrl}${path}` : `${baseUrl}/${path}`
}

async function requestReply(
  protocol: SelfTestProtocol,
  baseUrl: string,
  apiKey: string,
  model: string,
): Promise<string | undefined> {
  if (protocol === 'anthropic') {
    const client = new Anthropic({
      apiKey,
      baseURL: baseUrl,
      timeout: SELF_TEST_TIMEOUT_MS,
      maxRetries: 0,
      // The SDK always addresses `/v1/messages`; configured Base URLs already include
      // their version prefix, so route its request below that exact user value.
      fetch: (_input, init) => fetch(requestUrl(baseUrl, 'messages'), init),
    })
    const response = await client.messages.create(
      {
        model,
        max_tokens: 4000,
        messages: [{ role: 'user', content: SELF_TEST_PROMPT }],
      },
      { signal: AbortSignal.timeout(SELF_TEST_TIMEOUT_MS) },
    )
    return response.content.find((block) => block.type === 'text')?.text
  }
  const client = new OpenAI({
    apiKey,
    baseURL: baseUrl,
    timeout: SELF_TEST_TIMEOUT_MS,
    maxRetries: 0,
  })
  const response = await client.chat.completions.create(
    {
      model,
      max_tokens: 4000,
      messages: [{ role: 'user', content: SELF_TEST_PROMPT }],
    },
    { signal: AbortSignal.timeout(SELF_TEST_TIMEOUT_MS) },
  )
  return response.choices[0]?.message.content ?? undefined
}

export async function selfTestModelProvider(env: Record<string, string>): Promise<{
  results: ProviderSelfTestResult[]
}> {
  const results: ProviderSelfTestResult[] = []
  const hasAnyProtocolConfig = PROTOCOL_CONFIGS.some((config) =>
    [config.baseUrlKey, config.apiKeyKey, config.modelKey].some((key) => Boolean(env[key])),
  )
  if (!hasAnyProtocolConfig) {
    for (const config of PROTOCOL_CONFIGS) {
      results.push({
        protocol: config.protocol,
        model: null,
        status: 'skipped',
        latency_ms: 0,
        error: { code: 'IncompleteConfig', message: '尚未配置服务地址、API 密钥和模型名' },
      })
    }
    return { results }
  }
  for (const config of PROTOCOL_CONFIGS) {
    const baseUrl = env[config.baseUrlKey]
    const apiKey = env[config.apiKeyKey]
    const modelRaw = env[config.modelKey]
    if (!baseUrl && !apiKey && !modelRaw) continue

    const parsed = parseModelWithContextWindow(modelRaw)
    const model = parsed?.clean || null
    if (!baseUrl || !apiKey || !model) {
      results.push({
        protocol: config.protocol,
        model,
        status: 'skipped',
        latency_ms: 0,
        error: { code: 'IncompleteConfig', message: '服务地址、API 密钥和模型名均为必填项' },
      })
      continue
    }
    if (!validBaseUrl(baseUrl)) {
      results.push({
        protocol: config.protocol,
        model,
        status: 'skipped',
        latency_ms: 0,
        error: { code: 'InvalidBaseUrl', message: '服务地址必须是 http(s) URL' },
      })
      continue
    }

    const startedAt = Date.now()
    try {
      const rawReply = await requestReply(config.protocol, baseUrl, apiKey, model)
      const latency_ms = Date.now() - startedAt
      if (!rawReply?.trim()) {
        results.push({
          protocol: config.protocol,
          model,
          status: 'failed',
          latency_ms,
          error: { code: 'InvalidResponse', message: '上游响应中没有可用的文本回复' },
        })
        continue
      }
      results.push({
        protocol: config.protocol,
        model,
        status: 'success',
        latency_ms,
        reply: redact(truncate(rawReply.trim(), MAX_REPLY_LENGTH), [apiKey]),
      })
    } catch (error) {
      const sdkError = error as { status?: number; name?: string; message?: string }
      // Both API SDKs inherit the native `Error` name. Distinguish their
      // APIUserAbortError by class name so our own deadline is not reported
      // as a network failure.
      const errorType = error instanceof Error ? error.constructor.name : ''
      const timeout =
        sdkError.name === 'APIConnectionTimeoutError' ||
        // The SDK converts our AbortSignal.timeout() into APIUserAbortError. It is
        // still this self-test's 25s deadline, not a user-cancelled operation.
        sdkError.name === 'APIUserAbortError' ||
        errorType === 'APIUserAbortError' ||
        sdkError.name === 'AbortError' ||
        sdkError.name === 'TimeoutError'
      const upstream = typeof sdkError.status === 'number'
      const invalidResponse = sdkError.name === 'SyntaxError'
      results.push({
        protocol: config.protocol,
        model,
        status: 'failed',
        latency_ms: Date.now() - startedAt,
        error: {
          code: timeout
            ? 'Timeout'
            : upstream
              ? 'UpstreamError'
              : invalidResponse
                ? 'InvalidResponse'
                : 'NetworkError',
          message: redact(sdkError.message || '网络请求失败', [apiKey]),
          ...(upstream ? { http_status: sdkError.status } : {}),
        },
      })
    }
  }
  return { results }
}
