import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { parseModelWithContextWindow } from './model-utils.js'

const SELF_TEST_TIMEOUT_MS = 25_000
const MAX_REPLY_LENGTH = 1_000
const MAX_ERROR_LENGTH = 1_000
const SELF_TEST_PROMPT = '请只回复：收到'

export type SelfTestProtocol = 'anthropic' | 'openai'

export interface ProviderSelfTestResult {
  protocol: SelfTestProtocol
  model: string | null
  status: 'success' | 'failed' | 'skipped'
  latencyMs: number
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
    httpStatus?: number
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

async function requestReply(
  protocol: SelfTestProtocol,
  baseUrl: string,
  apiKey: string,
  model: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | undefined> {
  if (protocol === 'anthropic') {
    // 与 Claude Code 实际调用一致：Anthropic SDK 对 baseURL 自动追加 /v1/messages，
    // 故 ANTHROPIC_BASE_URL 不应含 /v1（含则产生 /v1/v1/messages，Claude Code 同样失败）。
    // 不要用自定义 fetch 改写路径——旧实现把路径硬拼成 {base}/messages 去抵消"含 /v1"
    // 的配置，但真实能用的 provider（example/deepseek/doubao/glm…）base 都不含 /v1，
    // 导致自检路径与 Claude Code 不一致而误报（example-kimi-k3 自检报错根因）。
    const client = new Anthropic({
      apiKey,
      baseURL: baseUrl,
      timeout: timeoutMs,
      maxRetries: 0,
    })
    const response = await client.messages.create(
      {
        model,
        max_tokens: 4000,
        messages: [{ role: 'user', content: SELF_TEST_PROMPT }],
      },
      { signal },
    )
    // content 缺失保护：上游返回非 Anthropic 格式（HTML / 自家 JSON）时 SDK 不会抛错，
    // 而是返回 content 为 undefined 的对象。返回 undefined 让外层归 InvalidResponse，
    // 而非对 undefined 调 .find() 抛 TypeError 落入 NetworkError（example-kimi-k3 现场）。
    if (!Array.isArray(response.content)) return undefined
    return response.content.find((block) => block.type === 'text')?.text
  }
  const client = new OpenAI({
    apiKey,
    baseURL: baseUrl,
    timeout: timeoutMs,
    maxRetries: 0,
  })
  const response = await client.chat.completions.create(
    {
      model,
      max_tokens: 4000,
      messages: [{ role: 'user', content: SELF_TEST_PROMPT }],
    },
    { signal },
  )
  // choices 缺失保护（与 anthropic 分支对称）：SDK 对非标准 2xx 响应可能返回
  // choices 为 undefined 的对象，返回 undefined 让外层归 InvalidResponse。
  if (!Array.isArray(response.choices) || !response.choices[0]) return undefined
  return response.choices[0].message?.content ?? undefined
}

export async function selfTestModelProvider(
  env: Record<string, string>,
  options: { timeoutMs?: number } = {},
): Promise<{
  results: ProviderSelfTestResult[]
}> {
  const results: ProviderSelfTestResult[] = []
  const deadline = Date.now() + (options.timeoutMs ?? SELF_TEST_TIMEOUT_MS)
  const signal = AbortSignal.timeout(options.timeoutMs ?? SELF_TEST_TIMEOUT_MS)
  const hasAnyProtocolConfig = PROTOCOL_CONFIGS.some((config) =>
    [config.baseUrlKey, config.apiKeyKey, config.modelKey].some((key) => Boolean(env[key])),
  )
  if (!hasAnyProtocolConfig) {
    for (const config of PROTOCOL_CONFIGS) {
      results.push({
        protocol: config.protocol,
        model: null,
        status: 'skipped',
        latencyMs: 0,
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
        latencyMs: 0,
        error: { code: 'IncompleteConfig', message: '服务地址、API 密钥和模型名均为必填项' },
      })
      continue
    }
    if (!validBaseUrl(baseUrl)) {
      results.push({
        protocol: config.protocol,
        model,
        status: 'skipped',
        latencyMs: 0,
        error: { code: 'InvalidBaseUrl', message: '服务地址必须是 http(s) URL' },
      })
      continue
    }

    const startedAt = Date.now()
    try {
      const rawReply = await requestReply(
        config.protocol,
        baseUrl,
        apiKey,
        model,
        signal,
        Math.max(1, deadline - Date.now()),
      )
      const latencyMs = Date.now() - startedAt
      if (!rawReply?.trim()) {
        results.push({
          protocol: config.protocol,
          model,
          status: 'failed',
          latencyMs,
          error: { code: 'InvalidResponse', message: '上游响应中没有可用的文本回复' },
        })
        continue
      }
      results.push({
        protocol: config.protocol,
        model,
        status: 'success',
        latencyMs,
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
        latencyMs: Date.now() - startedAt,
        error: {
          code: timeout
            ? 'Timeout'
            : upstream
              ? 'UpstreamError'
              : invalidResponse
                ? 'InvalidResponse'
                : 'NetworkError',
          message: timeout
            ? '自测试请求超时'
            : upstream
              ? '上游服务拒绝了自测试请求'
              : invalidResponse
                ? '上游响应格式无效'
                : '无法连接上游服务',
          ...(upstream ? { httpStatus: sdkError.status } : {}),
        },
      })
    }
  }
  return { results }
}
