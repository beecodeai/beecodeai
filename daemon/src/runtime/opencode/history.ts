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
      const info = msg.info as Record<string, unknown>

      // 检查 message 级错误：当 parts 为空时，错误信息在 info.error 中
      const parts = msg.parts ?? []
      if (info.error && parts.length === 0) {
        const errInfo = info.error as Record<string, unknown>
        const errData = errInfo.data as Record<string, unknown> | undefined
        const errMsg = (errData?.message as string) || (errInfo.name as string) || 'Unknown error'
        const url = (errData?.metadata as Record<string, unknown>)?.url as string | undefined

        result.push(
          toSDKMessage({
            type: 'result',
            status: 'error',
            text: `模型调用失败: ${errMsg}${url ? ` (${url})` : ''}`,
          }),
        )
      } else {
        // 转换所有 parts（包括有 error 但有 parts 的情况）
        for (const part of parts) {
          const runtimeMessages = convertPart(part)
          for (const rm of runtimeMessages) {
            result.push(toSDKMessage(rm))
          }
        }
      }
    }
  }

  return result
}
