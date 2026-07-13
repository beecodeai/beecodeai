/**
 * V2 Durable Event → RuntimeMessage 转换
 *
 * V2 `client.v2.session.events({ sessionID })` 返回 SessionDurableEvent 流。
 * 每个 SSE 事件的 data 字段是 JSON 字符串，解析后按 event.type 分发。
 *
 * 事件 → RuntimeMessage 映射：
 * - session.next.text.ended     → text
 * - session.next.reasoning.ended → thinking
 * - session.next.tool.called     → tool_use
 * - session.next.tool.success    → tool_result
 * - session.next.tool.failed     → tool_result (is_error=true)
 * - session.next.step.ended      → result (success) when terminal, turnEnded based on finish
 * - session.next.step.failed     → result (error) + markTurnEnded（不 markDead，可恢复）
 * - session.next.retried         → 诊断日志，不产用户消息
 *
 * 注意：不能从 @opencode-ai/sdk/v2 导入具体类型（可能导致包版本冲突），
 * 本文件对所有 event data 使用动态类型访问。
 */

import type { RuntimeMessage } from '../types'

// ─── 公共类型 ────────────────────────────────────────────────────

/** 解析后的 V2 event 对象（弱类型，动态访问字段） */
export interface V2ParsedEvent {
  type?: string
  data?: Record<string, unknown>
  id?: string
}

/** converter 转换结果 */
export interface ConvertV2Result {
  /** 产出的 RuntimeMessage 数组（可能为空） */
  messages: RuntimeMessage[]
  /** 标记 turn 结束（step.ended 时设置） */
  turnEnded: boolean
  /** 标记 session 死亡（step.failed 时设置） */
  sessionDead: boolean
  /** 错误信息（如果有） */
  errorMessage?: string
}

// ─── SSE event 解析 ──────────────────────────────────────────────

/**
 * 解析 SSE event 为 V2ParsedEvent。
 *
 * hey-api SSE 客户端事件格式（实测）：
 * - raw.type → 事件类型（如 "session.next.text.ended"）
 * - raw.data → JSON 字符串（需 JSON.parse）
 * - 部分版本 data 可能已被自动 parse 为对象
 */
export function parseV2SSEEvent(raw: unknown): V2ParsedEvent | null {
  if (!raw || typeof raw !== 'object') return null

  const obj = raw as Record<string, unknown>

  // 事件类型：raw.type（hey-api）优先，其次 raw.event
  const eventType = (obj.type as string) || (obj.event as string) || undefined

  // data 可能是 JSON 字符串（最常见）或已 parse 的对象
  let data: Record<string, unknown> | undefined
  if (typeof obj.data === 'string') {
    try {
      data = JSON.parse(obj.data) as Record<string, unknown>
    } catch {
      return null
    }
  } else if (obj.data && typeof obj.data === 'object') {
    data = obj.data as Record<string, unknown>
  }

  if (!eventType && !data) return null

  // 如果 data 是事件 payload 但它自带 type 字段，优先用 data.type
  const type = eventType || (data?.type as string) || undefined
  const id = (obj.id as string) || (data?.id as string) || undefined

  return { type, data, id }
}

// ─── 主转换函数 ──────────────────────────────────────────────────

/**
 * 将单个 V2 durable event 转换为 RuntimeMessage 数组。
 *
 * @param parsed — parseV2SSEEvent 的返回值
 * @returns ConvertV2Result — 消息数组 + 生命周期标记
 */
export function convertV2Event(parsed: V2ParsedEvent): ConvertV2Result {
  const empty = { messages: [], turnEnded: false, sessionDead: false }

  if (!parsed.type) return empty

  const data = parsed.data

  switch (parsed.type) {
    case 'session.next.text.ended':
      return convertTextEnded(data)

    case 'session.next.reasoning.ended':
      return convertReasoningEnded(data)

    case 'session.next.tool.called':
      return convertToolCalled(data)

    case 'session.next.tool.success':
      return convertToolSuccess(data)

    case 'session.next.tool.failed':
      return convertToolFailed(data)

    case 'session.next.step.ended':
      return convertStepEnded(data)

    case 'session.next.step.failed':
      return convertStepFailed(data)

    // 以下事件不需要产出 RuntimeMessage，但可能需要生命周期标记
    case 'session.next.shell.started':
    case 'session.next.shell.ended':
    case 'session.next.text.started':
    case 'session.next.reasoning.started':
    case 'session.next.tool.input.started':
    case 'session.next.tool.input.ended':
    case 'session.next.tool.progress':
    case 'session.next.step.started':
    case 'session.next.prompted':
    case 'session.next.prompt.admitted':
    case 'session.next.agent.switched':
    case 'session.next.model.switched':
    case 'session.next.compaction.started':
    case 'session.next.compaction.ended':
      return empty

    case 'session.next.retried':
      console.warn(
        `[converter-v2] session.next.retried: attempt=${data?.attempt}, error=${JSON.stringify(data?.error)}`,
      )
      return empty

    default:
      console.warn(
        `[converter-v2] unknown event type: "${parsed.type}"`,
        parsed.data ? JSON.stringify(parsed.data).slice(0, 500) : '',
      )
      return empty
  }
}

// ─── 各事件类型转换 ─────────────────────────────────────────────

function convertTextEnded(data?: Record<string, unknown>): ConvertV2Result {
  const text = data?.text as string | undefined
  if (!text) return { messages: [], turnEnded: false, sessionDead: false }

  return {
    messages: [{ type: 'text', content: text }],
    turnEnded: false,
    sessionDead: false,
  }
}

function convertReasoningEnded(data?: Record<string, unknown>): ConvertV2Result {
  const text = data?.text as string | undefined
  if (!text) return { messages: [], turnEnded: false, sessionDead: false }

  return {
    messages: [{ type: 'thinking', content: text }],
    turnEnded: false,
    sessionDead: false,
  }
}

function convertToolCalled(data?: Record<string, unknown>): ConvertV2Result {
  if (!data) return { messages: [], turnEnded: false, sessionDead: false }

  const callID = data.callID as string
  const tool = data.tool as string
  const input = (data.input as Record<string, unknown>) || {}

  if (!callID) return { messages: [], turnEnded: false, sessionDead: false }

  return {
    messages: [
      {
        type: 'tool_use',
        id: callID,
        name: tool || 'unknown',
        input,
      },
    ],
    turnEnded: false,
    sessionDead: false,
  }
}

function convertToolSuccess(data?: Record<string, unknown>): ConvertV2Result {
  if (!data) return { messages: [], turnEnded: false, sessionDead: false }

  const callID = data.callID as string
  if (!callID) return { messages: [], turnEnded: false, sessionDead: false }

  // content 是 LlmToolContent[]，提取可读文本
  const content = extractToolContent(data)

  return {
    messages: [
      {
        type: 'tool_result',
        tool_use_id: callID,
        content,
      },
    ],
    turnEnded: false,
    sessionDead: false,
  }
}

function convertToolFailed(data?: Record<string, unknown>): ConvertV2Result {
  if (!data) return { messages: [], turnEnded: false, sessionDead: false }

  const callID = data.callID as string
  if (!callID) return { messages: [], turnEnded: false, sessionDead: false }

  // 优先用 error message，其次提取 content
  const error = data.error as Record<string, unknown> | undefined
  const errorMsg = error?.message as string | undefined
  const content = errorMsg || extractToolContent(data) || 'Tool execution failed'

  return {
    messages: [
      {
        type: 'tool_result',
        tool_use_id: callID,
        content,
        is_error: true,
      },
    ],
    turnEnded: false,
    sessionDead: false,
  }
}

/**
 * 终步 finish 值：这些值表示当前 step 是 turn 的最后一步（模型已完成，不再调工具）。
 * 来源：Vercel AI SDK LanguageModelV3FinishReason（opencode 通过 @ai-sdk/anthropic 透传）。
 */
const TERMINAL_FINISH_VALUES = new Set(['stop', 'length', 'content-filter'])

function convertStepEnded(data?: Record<string, unknown>): ConvertV2Result {
  const finish = data?.finish as string | undefined

  // 'tool-calls' → 中间步，turn 未结束
  if (finish === 'tool-calls') {
    return { messages: [], turnEnded: false, sessionDead: false }
  }

  // 'error' → 终步，但语义是错误完成（模型/Provider 以 error finish 结束）
  if (finish === 'error') {
    const errorMsg = (data?.error as Record<string, unknown> | undefined)?.message as
      | string
      | undefined
    return {
      messages: [
        { type: 'result', status: 'error', text: errorMsg || 'Model finished with error' },
      ],
      turnEnded: true,
      sessionDead: false,
    }
  }

  // 已知终步值 → 正常结束
  if (finish && TERMINAL_FINISH_VALUES.has(finish)) {
    return {
      messages: [{ type: 'result', status: 'success', text: 'Turn completed' }],
      turnEnded: true,
      sessionDead: false,
    }
  }

  // 未识别/缺失 finish → 保守兜底：当终步处理 + 可观测诊断
  if (finish) {
    console.warn(
      `[converter-v2] step.ended with unrecognized finish="${finish}", treating as terminal`,
    )
  } else {
    console.warn('[converter-v2] step.ended with missing finish field, treating as terminal')
  }

  return {
    messages: [{ type: 'result', status: 'success', text: 'Turn completed' }],
    turnEnded: true,
    sessionDead: false,
  }
}

function convertStepFailed(data?: Record<string, unknown>): ConvertV2Result {
  let errorMsg = 'Step failed'

  const error = data?.error as Record<string, unknown> | undefined
  if (error) {
    const message = error.message as string | undefined
    const name = error.name as string | undefined
    if (message) {
      errorMsg = message
    } else if (name) {
      errorMsg = name
    }
  }

  // step.failed → 结束当前 turn，但 session 保持存活（可恢复，Boss 已定调）
  return {
    messages: [
      {
        type: 'result',
        status: 'error',
        text: errorMsg,
      },
    ],
    turnEnded: true,
    sessionDead: false,
    errorMessage: errorMsg,
  }
}

// ─── helpers ────────────────────────────────────────────────��────

/**
 * 从 ToolSuccess/ToolFailed 的 data 中提取可读的文本内容。
 *
 * V2 tool content 是 LlmToolContent[] 数组，每个元素有 type 字段：
 * - text → 直接取 text 字段
 * - image → 描述
 * - 其他 → JSON.stringify
 */
function extractToolContent(data: Record<string, unknown>): string {
  const content = data.content as Array<Record<string, unknown>> | undefined
  if (!content || !Array.isArray(content)) {
    // 回退：尝试从 structured 或 result 提取
    const structured = data.structured as Record<string, unknown> | undefined
    if (structured) {
      return JSON.stringify(structured)
    }
    const result = data.result
    if (result !== undefined && result !== null) {
      return typeof result === 'string' ? result : JSON.stringify(result)
    }
    return ''
  }

  const parts: string[] = []
  for (const item of content) {
    const type = item.type as string | undefined
    switch (type) {
      case 'text':
        if (item.text && typeof item.text === 'string') {
          parts.push(item.text)
        }
        break
      case 'image':
        if (item.image) {
          parts.push(`[Image: ${typeof item.image === 'string' ? item.image : 'embedded'}]`)
        }
        break
      default:
        parts.push(JSON.stringify(item))
    }
  }
  return parts.join('\n')
}
