import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { RuntimeOutput } from '../interface'

type ClaudeMessage = {
  type: string
  subtype?: string
  message?: {
    content?: Array<{ type: string; thinking?: string; [key: string]: unknown }>
    [key: string]: unknown
  }
  [key: string]: unknown
}

/** Preserve the SDK message as raw while removing non-user-visible normalized content. */
export function normalizeClaudeMessage(message: unknown): RuntimeOutput {
  const sdkMessage = message as ClaudeMessage
  if (
    sdkMessage.type === 'result' &&
    (sdkMessage.terminal_reason === 'aborted_streaming' ||
      sdkMessage.terminal_reason === 'aborted_tools')
  ) {
    const { errors: _errors, ...result } = sdkMessage
    return {
      raw: message,
      normalized: [
        {
          ...result,
          subtype: 'success',
          is_error: false,
          result: 'Turn interrupted',
        } as unknown as SDKMessage,
      ],
      rawContentType: 'sdk_message',
    }
  }

  if (
    sdkMessage.type === 'system' &&
    (sdkMessage.subtype === 'thinking_tokens' ||
      sdkMessage.subtype === 'task_started' ||
      sdkMessage.subtype === 'task_notification')
  ) {
    return { raw: message, normalized: [], rawContentType: 'sdk_message' }
  }

  // 上下文压缩完成：统一成稳定 subtype，App 据此显示可读标记。
  // raw 保留完整 SDK 消息（含 compact_metadata），normalized 只落一条。
  if (sdkMessage.type === 'system' && sdkMessage.subtype === 'compact_boundary') {
    return {
      raw: message,
      normalized: [{ type: 'system', subtype: 'context_compaction' } as unknown as SDKMessage],
      rawContentType: 'sdk_message',
    }
  }

  if (sdkMessage.type === 'assistant' && Array.isArray(sdkMessage.message?.content)) {
    const filtered = sdkMessage.message.content.filter(
      (block) => !(block.type === 'thinking' && (block.thinking ?? '').trim() === ''),
    )
    if (filtered.length !== sdkMessage.message.content.length) {
      return {
        raw: message,
        normalized:
          filtered.length === 0
            ? []
            : [
                {
                  ...sdkMessage,
                  message: { ...sdkMessage.message, content: filtered },
                } as unknown as SDKMessage,
              ],
        rawContentType: 'sdk_message',
      }
    }
  }

  return { raw: message, normalized: [message as SDKMessage], rawContentType: 'sdk_message' }
}
