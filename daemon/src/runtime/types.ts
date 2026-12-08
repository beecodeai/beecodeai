/**
 * RuntimeMessage 内部类型 — 仅非 Claude Runtime 使用
 *
 * ClaudeRuntime: SDK query ──直通──► SDKMessage（不经过 RuntimeMessage）
 *
 * CodexRuntimeSession/OpenCodeRuntimeSession/AcpRuntime:
 *   Item/Part/Update ──► RuntimeMessage ──► toSDKMessage() ──► SDKMessage
 *
 * 集中转换逻辑，避免每个 Runtime 各自实现 SDKMessage 拼装。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'

/** 内部消息类型（~10 种） */
export type RuntimeMessage =
  | { type: 'thinking'; content: string; signature?: string }
  | { type: 'text'; content: string }
  | { type: 'user_text'; content: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | {
      type: 'tool_result'
      tool_use_id: string
      content:
        | string
        | Array<
            | { type: 'text'; text: string }
            | {
                type: 'image'
                source: { type: 'base64'; data: string; mediaType: string }
              }
          >
      is_error?: boolean
      /** 结构化工具状态：只有转后台（promoted）的 bash 会带 'running'，其余不出现。 */
      tool_status?: 'running'
    }
  | { type: 'result'; status: 'success' | 'error'; text: string; usage?: unknown }
  | { type: 'interrupted' }
  | { type: 'init'; sessionId: string; model: string }
  | { type: 'system'; subtype: string; data: Record<string, unknown> }
  | { type: 'terminated'; reason: string }

/**
 * 将 RuntimeMessage 转换为 Claude SDKMessage 格式。
 *
 * 所有非 Claude Runtime 共用此函数，将各自的内部消息格式统一为 SDKMessage。
 * ClaudeRuntime 不使用此函数（SDK 直接产出 SDKMessage）。
 */
export function toSDKMessage(msg: RuntimeMessage): SDKMessage {
  switch (msg.type) {
    case 'thinking':
      // 映射为 Anthropic 原生 thinking content block（webapp ThinkingBlockView 折叠展示）。
      // signature 来自 Pi ThinkingContent.thinkingSignature；缺失时空串（webapp 不校验）。
      return {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'thinking', thinking: msg.content, signature: msg.signature ?? '' }],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage

    case 'text':
      return {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: msg.content }],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage

    case 'user_text':
      return {
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'text', text: msg.content }],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage

    case 'tool_use':
      return {
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: msg.id, name: msg.name, input: msg.input }],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage

    case 'tool_result':
      return {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: msg.tool_use_id,
              content: msg.content,
              is_error: msg.is_error,
              ...(msg.tool_status ? { tool_status: msg.tool_status } : {}),
            },
          ],
        },
        parent_tool_use_id: null,
      } as unknown as SDKMessage

    case 'result':
      return {
        type: 'result',
        subtype: msg.status === 'success' ? 'success' : 'error_during_execution',
        result: msg.text,
        is_error: msg.status === 'error',
        // errors 数组让前端区分"用户中断"（无 errors）和"API 错误"（有 errors）
        ...(msg.status === 'error' ? { errors: [msg.text] } : {}),
        usage: msg.usage,
      } as unknown as SDKMessage

    case 'interrupted':
      // 用户主动中断。映射为 success + terminal_reason=aborted_streaming，
      // 前端 success 分支据此识别中断并统一显示 *[已中断]*。
      return {
        type: 'result',
        subtype: 'success',
        result: 'Turn interrupted',
        is_error: false,
        terminal_reason: 'aborted_streaming',
      } as unknown as SDKMessage

    case 'init':
      return {
        type: 'system',
        subtype: 'init',
        sessionId: msg.sessionId,
        model: msg.model,
      } as unknown as SDKMessage
    case 'system':
      return {
        type: 'system',
        subtype: msg.subtype,
        ...msg.data,
      } as unknown as SDKMessage

    case 'terminated':
      return {
        type: 'system',
        subtype: 'status',
        status: msg.reason,
      } as SDKMessage
  }
}
