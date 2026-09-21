/**
 * observation/parse — 请求/响应旁路解析。
 *
 * 只做语义提取，不改写转发字节：
 * - 请求：有界缓冲内解析 model / stream（整体 JSON 或截断前缀均可）。
 * - 响应：按首个字节判定 SSE / 非流式 JSON，提取首个有效模型事件时刻、usage、
 *   响应模型与错误。
 *
 * 有效模型事件 = text / thinking / tool_call / refusal 增量；SSE 注释、ping、
 * role-only、空 delta、message_start/response.created 等纯信封事件都不算。
 */

import type { EndpointClass, ObservationModelApi } from './types'

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

/**
 * 从请求 body 解析 model / stream。
 *
 * 请求体可能超大而被有界缓冲截断，整体 JSON.parse 会失败；此时退回前缀正则提取
 * （model 通常在 body 前部），提取不到就返回 null，不猜测。
 */
export function parseRequestMeta(buffer: Uint8Array): {
  model: string | null
  stream: boolean | null
} {
  const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer)
  try {
    const parsed = asRecord(JSON.parse(text))
    if (parsed) {
      return {
        model: asString(parsed.model),
        stream: typeof parsed.stream === 'boolean' ? parsed.stream : null,
      }
    }
  } catch {
    // 截断 prefix 无法整体解析，退回前缀提取
  }
  const modelMatch = /"model"\s*:\s*"([^"]{1,200})"/u.exec(text)
  const streamMatch = /"stream"\s*:\s*(true|false)/u.exec(text)
  return {
    model: modelMatch ? modelMatch[1] : null,
    stream: streamMatch ? streamMatch[1] === 'true' : null,
  }
}

export function endpointClassForPath(path: string): EndpointClass {
  // token 计数不是生成调用，不计入模型请求统计（Gap 5）
  if (path.includes('count_tokens')) return 'other'
  if (/\/messages(\/|$)/u.test(path)) return 'messages'
  if (path.includes('/chat/completions')) return 'chatCompletions'
  if (/\/responses(\/|$)/u.test(path)) return 'responses'
  return 'other'
}

export interface StreamObservation {
  firstModelEventAt: number | null
  lastModelEventAt: number | null
  streamGapMaxMs: number | null
  responseModel: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  reasoningTokens: number | null
  errorClass: string | null
}

interface MutableObservation extends StreamObservation {
  gapMax: number
}

function emptyObservation(): MutableObservation {
  return {
    firstModelEventAt: null,
    lastModelEventAt: null,
    streamGapMaxMs: null,
    responseModel: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    errorClass: null,
    gapMax: 0,
  }
}

/** 增量旁路解析器。push 收到的必须是**解压后**的字节；解析失败只丢语义字段。 */
export class StreamObserver {
  private readonly modelApi: ObservationModelApi | null
  private readonly now: () => number
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })
  private buffer = ''
  private nonStreamBody = ''
  private mode: 'sse' | 'json' | null = null
  private readonly observation = emptyObservation()

  constructor(options: { modelApi: ObservationModelApi | null; now?: () => number }) {
    this.modelApi = options.modelApi
    this.now = options.now ?? (() => Date.now())
  }

  private markModelEvent(): void {
    const at = this.now()
    if (this.observation.firstModelEventAt === null) {
      this.observation.firstModelEventAt = at
    } else if (this.observation.lastModelEventAt !== null) {
      const gap = at - this.observation.lastModelEventAt
      if (gap > this.observation.gapMax) this.observation.gapMax = gap
    }
    this.observation.lastModelEventAt = at
  }

  push(chunk: Uint8Array): void {
    this.ingest(this.decoder.decode(chunk, { stream: true }))
  }

  private ingest(text: string): void {
    if (text.length === 0) return
    const normalized = text.replace(/\r\n?/gu, '\n')
    if (this.mode === null) {
      this.buffer += normalized
      const trimmed = this.buffer.trimStart()
      if (trimmed.length === 0) return
      this.mode = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'sse'
      if (this.mode === 'json') {
        this.nonStreamBody = this.buffer
        this.buffer = ''
      } else {
        this.drainSse()
      }
      return
    }
    if (this.mode === 'sse') {
      this.buffer += normalized
      this.drainSse()
    } else {
      this.nonStreamBody += normalized
    }
  }

  private drainSse(): void {
    let index = this.buffer.indexOf('\n\n')
    while (index !== -1) {
      const rawEvent = this.buffer.slice(0, index)
      this.buffer = this.buffer.slice(index + 2)
      this.handleSseEvent(rawEvent)
      index = this.buffer.indexOf('\n\n')
    }
  }

  private handleSseEvent(rawEvent: string): void {
    const dataLines = rawEvent
      .split('\n')
      .map((line) => line.trimStart())
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice('data:'.length).trim())
    const payload = dataLines.join('\n')
    if (payload.length === 0 || payload === '[DONE]') return
    let parsed: unknown
    try {
      parsed = JSON.parse(payload)
    } catch {
      return
    }
    this.handleEventObject(parsed)
  }

  private handleEventObject(payload: unknown): void {
    const event = asRecord(payload)
    if (!event) return
    const type = asString(event.type)
    if (type === 'error' || event.error != null) {
      this.observation.errorClass = asString(asRecord(event.error)?.type) ?? 'stream_error'
      return
    }

    if (this.modelApi === 'anthropic.messages') {
      this.handleAnthropic(event)
      return
    }
    if (this.modelApi === 'openai.chat') {
      this.handleOpenAiChat(event)
      return
    }
    if (this.modelApi === 'openai.responses') {
      this.handleOpenAiResponses(event, type)
      return
    }
    // 未声明 modelApi：按可见事件形状泛化识别
    if (event.choices !== undefined) this.handleOpenAiChat(event)
    else if (type?.startsWith('content_block_delta') || type === 'message_start')
      this.handleAnthropic(event)
  }

  private handleAnthropic(event: Record<string, unknown>): void {
    const type = asString(event.type)
    if (type === 'message_start') {
      const message = asRecord(event.message)
      if (message) {
        if (this.observation.responseModel === null)
          this.observation.responseModel = asString(message.model)
        this.applyUsage(asRecord(message.usage))
      }
      return
    }
    if (type === 'message_delta') {
      this.applyUsage(asRecord(event.usage))
      return
    }
    if (type === 'content_block_delta') {
      const delta = asRecord(event.delta)
      const deltaType = delta ? asString(delta.type) : null
      if (
        deltaType === 'text_delta' ||
        deltaType === 'thinking_delta' ||
        deltaType === 'input_json_delta' ||
        deltaType === 'signature_delta'
      ) {
        this.markModelEvent()
      }
    }
  }

  private handleOpenAiChat(event: Record<string, unknown>): void {
    if (this.observation.responseModel === null)
      this.observation.responseModel = asString(event.model)
    this.applyUsage(asRecord(event.usage))
    const choices = event.choices
    if (!Array.isArray(choices)) return
    for (const choice of choices) {
      const delta = asRecord(asRecord(choice)?.delta)
      if (!delta) continue
      const hasText = typeof delta.content === 'string' && delta.content.length > 0
      const hasReasoning =
        (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
        (typeof delta.reasoning === 'string' && delta.reasoning.length > 0)
      const hasToolCalls = Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0
      const hasFunctionCall = delta.function_call !== undefined
      if (hasText || hasReasoning || hasToolCalls || hasFunctionCall) this.markModelEvent()
    }
  }

  private handleOpenAiResponses(event: Record<string, unknown>, type: string | null): void {
    const response = asRecord(event.response)
    if (response && this.observation.responseModel === null) {
      this.observation.responseModel = asString(response.model)
    }
    if (type === 'response.completed' && response) {
      this.applyUsage(asRecord(response.usage))
      return
    }
    if (
      type === 'response.output_text.delta' ||
      type === 'response.reasoning_summary_text.delta' ||
      type === 'response.reasoning_text.delta' ||
      type === 'response.function_call_arguments.delta' ||
      type === 'response.refusal.delta'
    ) {
      this.markModelEvent()
    }
  }

  private applyUsage(usage: Record<string, unknown> | null): void {
    if (!usage) return
    const input = usage.input_tokens ?? usage.prompt_tokens
    const output = usage.output_tokens ?? usage.completion_tokens
    const cacheRead =
      usage.cache_read_input_tokens ??
      asRecord(usage.prompt_tokens_details)?.cached_tokens ??
      asRecord(usage.input_tokens_details)?.cached_tokens
    const cacheWrite = usage.cache_creation_input_tokens
    const reasoning =
      usage.reasoning_tokens ??
      asRecord(usage.completion_tokens_details)?.reasoning_tokens ??
      asRecord(usage.output_tokens_details)?.reasoning_tokens
    // output/reasoning 在流式里是累计值：message_start 常先给 0，最终值在 message_delta，
    // 因此取最后一个非空值（覆盖），否则会把 0 当最终输出。
    const outputValue = asNumber(output)
    const reasoningValue = asNumber(reasoning)
    if (this.observation.inputTokens === null) this.observation.inputTokens = asNumber(input)
    if (outputValue !== null) this.observation.outputTokens = outputValue
    if (this.observation.cacheReadTokens === null)
      this.observation.cacheReadTokens = asNumber(cacheRead)
    if (this.observation.cacheWriteTokens === null)
      this.observation.cacheWriteTokens = asNumber(cacheWrite)
    if (reasoningValue !== null) this.observation.reasoningTokens = reasoningValue
  }

  finish(): StreamObservation {
    const tail = this.decoder.decode()
    if (tail.length > 0) this.ingest(tail)
    if (this.mode === 'sse' && this.buffer.trim().length > 0) this.drainSse()
    if (this.mode === 'json' && this.nonStreamBody.length > 0) {
      this.parseNonStreamBody(this.nonStreamBody)
    }
    this.observation.streamGapMaxMs = this.observation.gapMax > 0 ? this.observation.gapMax : null
    const { gapMax: _gapMax, ...result } = this.observation
    return result
  }

  private parseNonStreamBody(body: string): void {
    try {
      const parsed = asRecord(JSON.parse(body))
      if (!parsed) return
      if (this.observation.responseModel === null)
        this.observation.responseModel = asString(parsed.model)
      this.applyUsage(asRecord(parsed.usage))
      if (this.observation.errorClass === null)
        this.observation.errorClass = asString(asRecord(parsed.error)?.type)
    } catch {
      // ignore
    }
  }
}
