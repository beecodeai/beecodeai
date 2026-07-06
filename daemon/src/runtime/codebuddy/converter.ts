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
 * 将 CodeBuddy Message 转换为 SDKMessage。
 * 返回 null 表示该消息应被跳过（内部消息类型、file-history-snapshot 等）。
 */
export function convertCodeBuddyMessage(msg: Message): SDKMessage | null {
  const m = msg as unknown as Raw
  switch (m.type) {
    case 'system':
      return convertSystemMessage(m)
    case 'assistant':
      return convertAssistantMessage(m)
    case 'user':
      return convertUserMessage(m)
    case 'result':
      return convertResultMessage(m)
    case 'stream_event':
      // includePartialMessages=false 时不产出，保留此分支以防未来开启
      return null
    case 'error':
      // ErrorMessage → result/error（对齐 session.error 语义）
      return {
        type: 'result',
        subtype: 'error_during_execution',
        result: m.error,
        is_error: true,
        errors: [m.error],
      } as SDKMessage
    default:
      // file-history-snapshot / topic / ai-title / tool_progress / status → 跳过
      return null
  }
}

/** system/init → system/init SDKMessage */
function convertSystemMessage(msg: Raw): SDKMessage | null {
  if (msg.subtype === 'init') {
    return {
      type: 'system',
      subtype: 'init',
      session_id: msg.session_id,
      model: msg.model,
      tools: msg.tools,
      mcp_servers: msg.mcp_servers,
      permissionMode: msg.permissionMode,
      slash_commands: msg.slash_commands,
    } as SDKMessage
  }
  if (msg.subtype === 'compact_boundary') {
    return {
      type: 'system',
      subtype: 'compact_boundary',
    } as SDKMessage
  }
  // 其他 status subtype → 跳过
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
  } as SDKMessage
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
  } as SDKMessage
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
    ...(msg.is_error && 'errors' in msg ? { errors: msg.errors } : {}),
  } as SDKMessage
}
