/**
 * OpenCode 历史查询 — 离线可用
 *
 * 通过 session.messages() REST API 获取完整消息+parts，
 * 然后转换为 SDKMessage[]。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { toSDKMessage } from '../types'
import { convertPart } from './converter'

/** V2 与 V1 OpencodeClient 均支持的 session 查询接口（松散类型） */
interface OpencodeClientLike {
  session: {
    messages(params: unknown): Promise<{ data?: Array<unknown> }>
  }
}

/**
 * 获取 OpenCode session 的历史消息。
 *
 * @param client OpenCode 客户端
 * @param opencodeSessionId OpenCode session ID（ses_xxx）
 * @returns SDKMessage[]
 */
export async function getOpenCodeHistory(
  client: OpencodeClientLike,
  opencodeSessionId: string,
): Promise<SDKMessage[]> {
  const s = client.session as unknown as {
    messages: (p: unknown) => Promise<{ data?: Array<Record<string, unknown>> }>
  }
  const response = await s.messages({ sessionID: opencodeSessionId } as never)

  const messages = response.data ?? []
  const result: SDKMessage[] = []

  for (const msg of messages as Array<Record<string, unknown>>) {
    const info = msg.info as Record<string, unknown>
    // 用户消息
    if (info.role === 'user') {
      const parts = (msg.parts as Array<Record<string, unknown>>) || []
      for (const part of parts) {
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
    if (info.role === 'assistant') {
      const parts = (msg.parts as Array<Record<string, unknown>>) || []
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

/**
 * OpenCode V2 session 历史查询。
 *
 * V2 projected message shape:
 *   { type: "user"|"assistant", text?: string, content?: Array<{type,text}> }
 */
export async function getOpenCodeHistoryV2(
  client: {
    v2: {
      session: {
        messages: (p: {
          sessionID: string
          order?: 'asc' | 'desc'
          limit?: number
          cursor?: string
        }) => Promise<{ data?: { data?: Array<Record<string, unknown>> } }>
      }
    }
  },
  opencodeSessionId: string,
): Promise<SDKMessage[]> {
  const response = await client.v2.session.messages({
    sessionID: opencodeSessionId,
    order: 'asc',
  })
  const messages = response.data?.data ?? []
  const result: SDKMessage[] = []

  for (const msg of messages) {
    const msgType = msg.type as string

    if (msgType === 'user') {
      result.push({
        type: 'user',
        message: { role: 'user', content: msg.text ? [{ type: 'text', text: msg.text }] : [] },
        parent_tool_use_id: null,
      } as unknown as SDKMessage)
    }

    if (msgType === 'assistant') {
      const content = (msg.content as Array<Record<string, unknown>>) || []
      for (const item of content) {
        const itemType = item.type as string
        if (itemType === 'text' && item.text) {
          result.push(toSDKMessage({ type: 'text', content: item.text as string }))
        } else if (itemType === 'reasoning' && item.text) {
          result.push(toSDKMessage({ type: 'thinking', content: item.text as string }))
        } else if (itemType === 'tool') {
          // V2 projected tool items
          const runtimeMessages = convertPart(item)
          for (const rm of runtimeMessages) {
            result.push(toSDKMessage(rm))
          }
        }
      }
    }
  }

  return result
}
