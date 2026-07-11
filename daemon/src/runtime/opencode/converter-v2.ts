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
 * - session.next.step.ended      → result (success) + markTurnEnded
 * - session.next.step.failed     → result (error) + markDead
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
 * V2 SSE event 格式：
 * - data 字段可能是 JSON 字符串（需 JSON.parse）
 * - event 字段可能是事件类型（如 "session.next.text.ended"）
 * - 也可能 data 本身已经是对象（hey-api 客户端行为）
 */
export function parseV2SSEEvent(raw: unknown): V2ParsedEvent | null {
  if (!raw || typeof raw !== 'object') return null

  const obj = raw as Record<string, unknown>

  // 尝试从 data 字段解析
  if (typeof obj.data === 'string') {
    try {
      const parsed = JSON.parse(obj.data) as Record<string, unknown>
      return {
        type: (obj.event as string) || (parsed.type as string),
        data: parsed,
        id: (obj.id as string) || (parsed.id as string),
      }
    } catch {
      return null
    }
  }

  // data 已经是对象（hey-api 自动 parse 的情况）
  if (obj.data && typeof obj.data === 'object') {
    const data = obj.data as Record<string, unknown>
    return {
      type: (obj.event as string) || (data.type as string),
      data,
      id: (obj.id as string) || (data.id as string),
    }
  }

  // data 是其他类型
  if (obj.event) {
    return {
      type: obj.event as string,
      data: obj.data as Record<string, unknown> | undefined,
      id: obj.id as string,
    }
  }

  return null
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
    case 'session.next.retried':
      return empty

    default:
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

function convertStepEnded(_data?: Record<string, unknown>): ConvertV2Result {
  return {
    messages: [
      {
        type: 'result',
        status: 'success',
        text: 'Turn completed',
      },
    ],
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

  return {
    messages: [
      {
        type: 'result',
        status: 'error',
        text: errorMsg,
      },
    ],
    turnEnded: false,
    sessionDead: true,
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
