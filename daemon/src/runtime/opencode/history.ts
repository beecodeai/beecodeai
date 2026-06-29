/**
 * OpenCode 历史查询 — 离线可用
 *
 * 通过 session.messages() REST API 获取完整消息+parts，
 * 然后转换为 SDKMessage[]。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { OpencodeClient } from '@opencode-ai/sdk'
import { toSDKMessage } from '../types'
import { convertPart } from './converter'

/**
 * 获取 OpenCode session 的历史消息。
 *
 * @param client OpenCode 客户端
 * @param opencodeSessionId OpenCode session ID（ses_xxx）
 * @returns SDKMessage[]
 */
export async function getOpenCodeHistory(
  client: OpencodeClient,
  opencodeSessionId: string,
): Promise<SDKMessage[]> {
  const response = await client.session.messages({
    path: { id: opencodeSessionId },
  })

  const messages = response.data ?? []
  const result: SDKMessage[] = []

  for (const msg of messages) {
    // 用户消息
    if (msg.info.role === 'user') {
      // 提取用户消息的文本
      for (const part of msg.parts) {
        if (part.type === 'text') {
          result.push({
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'text', text: part.text }],
            },
            parent_tool_use_id: null,
          } as unknown as SDKMessage)
        }
      }
    }

    // assistant 消息
    if (msg.info.role === 'assistant') {
      // 转换所有 parts
      for (const part of msg.parts) {
        const runtimeMessages = convertPart(part)
        for (const rm of runtimeMessages) {
          result.push(toSDKMessage(rm))
        }
      }
    }
  }

  return result
}
