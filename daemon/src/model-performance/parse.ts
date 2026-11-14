/**
 * performance/parse — 请求/响应旁路解析。
 *
 * 只做语义提取，不改写转发字节：
 * - 请求：有界缓冲内解析 model / stream（整体 JSON 或截断前缀均可）。
 * - 响应：按首个字节判定 SSE / 非流式 JSON，提取首个有效模型事件时刻、usage、
 *   响应模型与错误。
 *
 * 有效模型事件 = text / thinking / tool_call / refusal 增量；SSE 注释、ping、
 * role-only、空 delta、message_start/response.created 等纯信封事件都不算。
 */

import type { EndpointClass, PerformanceModelApi } from './types'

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
 * 归一化「输入总量」：OpenAI 的 prompt_tokens 已含 cached；Anthropic 的 input_tokens 只是
 * 非缓存部分，总量 = input_tokens + cache_creation + cache_read。缺失为 null。
 */
function normalizeInputTokens(usage: Record<string, unknown>): number | null {
  const prompt = asNumber(usage.prompt_tokens)
  if (prompt !== null) return prompt
  const raw = asNumber(usage.input_tokens)
  if (raw === null) return null
  const cacheRead = asNumber(usage.cache_read_input_tokens) ?? 0
  const cacheWrite = asNumber(usage.cache_creation_input_tokens) ?? 0
  return raw + cacheRead + cacheWrite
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
  if (/\/messages(\/|$)/u.test(path)) return 'anthropic.messages'
  if (path.includes('/chat/completions')) return 'openai.chat'
  if (/\/responses(\/|$)/u.test(path)) return 'openai.responses'
  return 'other'
}

export interface StreamPerformance {
  firstModelEventAt: number | null
  firstOutputAt: number | null
  visibleOutputBytes: number
  lastModelEventAt: number | null
  streamGapMaxMs: number | null
  responseModel: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  reasoningTokens: number | null
  errorClass: string | null
  /** 已观测到明确的流终止信号（[DONE]/finish_reason/message_stop/response.completed/完整非流式 JSON）。 */
  terminalSeen: boolean
}

interface MutablePerformance extends StreamPerformance {
  gapMax: number
}

function emptyPerformance(): MutablePerformance {
  return {
    firstModelEventAt: null,
    firstOutputAt: null,
    visibleOutputBytes: 0,
    lastModelEventAt: null,
    streamGapMaxMs: null,
    responseModel: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    reasoningTokens: null,
    errorClass: null,
    terminalSeen: false,
    gapMax: 0,
  }
}

/** 增量旁路解析器。push 收到的必须是**解压后**的字节；解析失败只丢语义字段。 */
export class StreamObserver {
  private readonly modelApi: PerformanceModelApi | null
  private readonly now: () => number
  private readonly decoder = new TextDecoder('utf-8', { fatal: false })
  private buffer = ''
  private nonStreamBody = ''
  private mode: 'sse' | 'json' | null = null
  private readonly performance = emptyPerformance()

  constructor(options: { modelApi: PerformanceModelApi | null; now?: () => number }) {
    this.modelApi = options.modelApi
    this.now = options.now ?? (() => Date.now())
  }

  private markModelEvent(): void {
    const at = this.now()
    if (this.performance.firstModelEventAt === null) {
      this.performance.firstModelEventAt = at
    } else if (this.performance.lastModelEventAt !== null) {
      const gap = at - this.performance.lastModelEventAt
      if (gap > this.performance.gapMax) this.performance.gapMax = gap
    }
    this.performance.lastModelEventAt = at
  }

  /** 可见输出：text / tool 入参；thinking/reasoning 不计入。 */
  private markVisibleOutput(text: string): void {
    if (this.performance.firstOutputAt === null) this.performance.firstOutputAt = this.now()
    this.performance.visibleOutputBytes += Buffer.byteLength(text, 'utf8')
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
    if (payload.length === 0) return
    if (payload === '[DONE]') {
      this.performance.terminalSeen = true
      return
    }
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
      this.performance.errorClass = asString(asRecord(event.error)?.type) ?? 'stream_error'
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
        if (this.performance.responseModel === null)
          this.performance.responseModel = asString(message.model)
        this.applyUsage(asRecord(message.usage))
      }
      return
    }
    if (type === 'message_stop') {
      this.performance.terminalSeen = true
      return
    }
    if (type === 'message_delta') {
      if (
        asString(asRecord(event.delta)?.stop_reason) !== null ||
        asString(event.stop_reason) !== null
      ) {
        this.performance.terminalSeen = true
      }
      this.applyUsage(asRecord(event.usage))
      return
    }
    if (type === 'content_block_delta') {
      const delta = asRecord(event.delta)
      const deltaType = delta ? asString(delta.type) : null
      if (deltaType === 'text_delta' || deltaType === 'input_json_delta') {
        this.markModelEvent()
        const text = asString(delta?.text) ?? asString(delta?.partial_json)
        if (text !== null) this.markVisibleOutput(text)
      } else if (deltaType === 'thinking_delta' || deltaType === 'signature_delta') {
        this.markModelEvent()
      }
    }
  }

  private handleOpenAiChat(event: Record<string, unknown>): void {
    if (this.performance.responseModel === null)
      this.performance.responseModel = asString(event.model)
    this.applyUsage(asRecord(event.usage))
    const choices = event.choices
    if (!Array.isArray(choices)) return
    for (const choice of choices) {
      const choiceRecord = asRecord(choice)
      if (!choiceRecord) continue
      const finishReason = asString(choiceRecord.finish_reason)
      if (finishReason !== null) this.performance.terminalSeen = true
      // 供应商内容审查（OpenAI finish_reason=content_filter）：独立错误类，
      // 由 gateway 提升为 outcome=contentFilter（任务 44038）。
      if (finishReason === 'content_filter') this.performance.errorClass = 'content_filter'
      const delta = asRecord(choiceRecord.delta)
      if (!delta) continue
      const hasText = typeof delta.content === 'string' && delta.content.length > 0
      const hasReasoning =
        (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) ||
        (typeof delta.reasoning === 'string' && delta.reasoning.length > 0)
      const toolCallTexts: string[] = []
      if (Array.isArray(delta.tool_calls)) {
        for (const toolCall of delta.tool_calls) {
          const args = asString(asRecord(asRecord(toolCall)?.function)?.arguments)
          if (args !== null) toolCallTexts.push(args)
        }
      }
      const functionArgs = asString(asRecord(delta.function_call)?.arguments)
      const hasToolCalls = toolCallTexts.length > 0
      const hasFunctionCall = functionArgs !== null
      if (hasText || hasReasoning || hasToolCalls || hasFunctionCall) {
        this.markModelEvent()
        if (hasText) this.markVisibleOutput(delta.content as string)
        for (const args of toolCallTexts) this.markVisibleOutput(args)
        if (functionArgs !== null) this.markVisibleOutput(functionArgs)
      }
    }
  }

  private handleOpenAiResponses(event: Record<string, unknown>, type: string | null): void {
    const response = asRecord(event.response)
    if (response && this.performance.responseModel === null) {
      this.performance.responseModel = asString(response.model)
    }
    if (type === 'response.completed') {
      this.performance.terminalSeen = true
      if (response) this.applyUsage(asRecord(response.usage))
      return
    }
    if (type === 'response.failed') {
      this.performance.terminalSeen = true
      if (this.performance.errorClass === null) {
        const error = asRecord(response?.error)
        this.performance.errorClass =
          asString(error?.code) ?? asString(error?.type) ?? 'response_failed'
      }
      return
    }
    if (type === 'response.incomplete') {
      this.performance.terminalSeen = true
      if (this.performance.errorClass === null) {
        const details = asRecord(response?.incomplete_details)
        this.performance.errorClass = asString(details?.reason) ?? 'response_incomplete'
      }
      return
    }
    if (
      type === 'response.output_text.delta' ||
      type === 'response.function_call_arguments.delta' ||
      type === 'response.custom_tool_call_input.delta' ||
      type === 'response.refusal.delta' ||
      type === 'response.reasoning_summary_text.delta' ||
      type === 'response.reasoning_text.delta'
    ) {
      this.markModelEvent()
      if (
        type === 'response.output_text.delta' ||
        type === 'response.function_call_arguments.delta' ||
        type === 'response.custom_tool_call_input.delta' ||
        type === 'response.refusal.delta'
      ) {
        const text = asString(event.delta)
        if (text !== null) this.markVisibleOutput(text)
      }
    }
  }

  private applyUsage(usage: Record<string, unknown> | null): void {
    if (!usage) return
    const input = normalizeInputTokens(usage)
    const output = usage.output_tokens ?? usage.completion_tokens
    const cacheRead =
      usage.cache_read_input_tokens ??
      asRecord(usage.prompt_tokens_details)?.cached_tokens ??
      asRecord(usage.input_tokens_details)?.cached_tokens
    const cacheWrite = usage.cache_creation_input_tokens
    const reasoning =
      usage.reasoning_tokens ??
      asRecord(usage.completion_tokens_details)?.reasoning_tokens ??
      asRecord(usage.output_tokens_details)?.reasoning_tokens ??
      asRecord(usage.output_tokens_details)?.thinking_tokens
    // output/reasoning 在流式里是累计值：message_start 常先给 0，最终值在 message_delta，
    // 因此取最后一个非空值（覆盖），否则会把 0 当最终输出。
    const outputValue = asNumber(output)
    const reasoningValue = asNumber(reasoning)
    if (this.performance.inputTokens === null) this.performance.inputTokens = asNumber(input)
    if (outputValue !== null) this.performance.outputTokens = outputValue
    if (this.performance.cacheReadTokens === null)
      this.performance.cacheReadTokens = asNumber(cacheRead)
    if (this.performance.cacheWriteTokens === null)
      this.performance.cacheWriteTokens = asNumber(cacheWrite)
    if (reasoningValue !== null) this.performance.reasoningTokens = reasoningValue
  }

  finish(): StreamPerformance {
    const tail = this.decoder.decode()
    if (tail.length > 0) this.ingest(tail)
    if (this.mode === 'sse' && this.buffer.trim().length > 0) this.drainSse()
    if (this.mode === 'json' && this.nonStreamBody.length > 0) {
      this.parseNonStreamBody(this.nonStreamBody)
    }
    this.performance.streamGapMaxMs = this.performance.gapMax > 0 ? this.performance.gapMax : null
    const { gapMax: _gapMax, ...result } = this.performance
    return result
  }

  private parseNonStreamBody(body: string): void {
    try {
      const parsed = asRecord(JSON.parse(body))
      if (!parsed) return
      this.performance.terminalSeen = true
      if (this.performance.responseModel === null)
        this.performance.responseModel = asString(parsed.model)
      this.applyUsage(asRecord(parsed.usage))
      // 非流式的 choices[].finish_reason=content_filter 与流式同源，不能漏记。
      if (this.performance.errorClass === null && Array.isArray(parsed.choices)) {
        for (const choice of parsed.choices) {
          if (asString(asRecord(choice)?.finish_reason) === 'content_filter') {
            this.performance.errorClass = 'content_filter'
            break
          }
        }
      }
      if (this.performance.errorClass === null)
        this.performance.errorClass = asString(asRecord(parsed.error)?.type)
    } catch {
      // ignore
    }
  }
}
