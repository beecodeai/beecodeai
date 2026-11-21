/**
 * CodeBuddy Message → SDKMessage 转换器
 *
 * CodeBuddy 的 ContentBlock 类型和 Claude SDK 完全同构（text/tool_use/tool_result/thinking），
 * 转换主要处理外层 Message 包装的字段映射和无关消息类型的过滤。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Message } from '@tencent-ai/agent-sdk'

/** 将 Message 转为通用 record 以消除联合类型的 index signature 问题 */
type Raw = Record<string, unknown>

/**
 * 将 CodeBuddy Message 转换为 SDKMessage（normalized 视图）。
 * 返回 null 表示不产出 normalized UI 消息；原始 message 仍由 CodeBuddyRuntimeSession
 * 无条件写入 raw 存储，未知消息不会因此丢失。
 */
export function convertCodeBuddyMessage(msg: Message): SDKMessage | null {
  const m = msg as unknown as Raw
  switch (m.type) {
    case 'system':
      return withRequestId(convertSystemMessage(m), m._requestId)
    case 'assistant':
      return withRequestId(convertAssistantMessage(m), m._requestId)
    case 'user':
      return withRequestId(convertUserMessage(m), m._requestId)
    case 'result':
      return withRequestId(convertResultMessage(m), m._requestId)
    case 'stream_event':
      // includePartialMessages=false 时不产出，保留此分支以防未来开启
      return null
    case 'error':
      return withRequestId(convertErrorMessage(m), m._requestId)
    // 已知的内部元数据/进度消息：不进 normalized，raw 仍由 session 落库。
    case 'file-history-snapshot':
    case 'topic':
    case 'ai-title':
    case 'tool_progress':
      return null
    default:
      // 上游 SDK 新增的消息类型：normalized 为空，raw 已落库；日志标记但不丢弃数据。
      console.warn(
        `[codebuddy-converter] Unknown message type: "${m.type}" (raw-only, not dropped)`,
      )
      return null
  }
}

/** 如果 requestId 存在则附加到 SDKMessage */
function withRequestId(msg: SDKMessage | null, requestId: unknown): SDKMessage | null {
  if (msg && requestId != null) {
    return { ...msg, _requestId: requestId } as unknown as SDKMessage
  }
  return msg
}

/** system/init → system/init SDKMessage */
function convertSystemMessage(msg: Raw): SDKMessage | null {
  if (msg.subtype === 'init') {
    return {
      type: 'system',
      subtype: 'init',
      sessionId: msg.sessionId,
      model: msg.model,
      tools: msg.tools,
      mcp_servers: msg.mcp_servers,
      permissionMode: msg.permissionMode,
      slash_commands: msg.slash_commands,
    } as unknown as SDKMessage
  }
  if (msg.subtype === 'compact_boundary') {
    return {
      type: 'system',
      subtype: 'context_compaction',
    } as unknown as SDKMessage
  }
  // task_notification → 归一化为标准 user.tool_result，前端 handleUserMessage → backfillToolResult 统一处理
  if (msg.subtype === 'task_notification') {
    return {
      type: 'user',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: msg.tool_use_id,
            content: (msg.summary as string) || (msg.status as string) || '',
            is_error: msg.status === 'failed',
          },
        ],
      },
      parent_tool_use_id: null,
    } as unknown as SDKMessage
  }
  // task_started / task_progress → tool 生命周期信息，ToolUseBlock 已展示，跳过
  if (msg.subtype === 'task_started' || msg.subtype === 'task_progress') {
    return null
  }
  // status/usage_update 是内部状态/计费事件：normalized 不产出 UI 消息，
  // 原始 payload 仍由 CodeBuddyRuntimeSession 无条件写入 raw 存储。
  if (msg.subtype === 'status' || msg.subtype === 'usage_update') {
    return null
  }
  // 其他未知 subtype：不丢弃数据，raw 已落库；normalized 为空并由日志标记。
  if (msg.subtype != null) {
    console.warn(
      `[codebuddy-converter] Unknown system subtype: "${msg.subtype}" (raw-only, not dropped)`,
    )
  }
  return null
}

/** assistant → assistant SDKMessage（ContentBlock 同构，直映射） */
function convertAssistantMessage(msg: Raw): SDKMessage {
  return {
    type: 'assistant',
    message: {
      role: 'assistant',
      content: (msg.message as Raw)?.content ?? [],
    },
    parent_tool_use_id: msg.parent_tool_use_id,
  } as unknown as SDKMessage
}

/** user → user SDKMessage */
function convertUserMessage(msg: Raw): SDKMessage {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: (msg.message as Raw)?.content ?? [],
    },
    parent_tool_use_id: msg.parent_tool_use_id,
  } as unknown as SDKMessage
}

/** result → result SDKMessage */
function convertResultMessage(msg: Raw): SDKMessage {
  return {
    type: 'result',
    subtype: msg.subtype,
    result: 'result' in msg ? msg.result : undefined,
    is_error: msg.is_error,
    num_turns: msg.num_turns,
    total_cost_usd: msg.total_cost_usd,
    usage: msg.usage,
    ...(msg.is_error ? { errors: 'errors' in msg ? msg.errors : [] } : {}),
  } as unknown as SDKMessage
}

/**
 * ErrorMessage → result/error SDKMessage（对齐 session.error 语义）。
 * 保留 _requestId 和 sessionId 用于问题排查。
 */
function convertErrorMessage(msg: Raw): SDKMessage | null {
  const errorStr = msg.error != null ? String(msg.error) : 'Unknown error'
  return {
    type: 'result',
    subtype: 'error_during_execution',
    result: errorStr,
    is_error: true,
    errors: [errorStr],
    ...(msg.sessionId != null ? { sessionId: msg.sessionId } : {}),
  } as unknown as SDKMessage
}
