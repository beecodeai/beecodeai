/**
 * Goose session 历史查询
 *
 * 通过短生命周期 goose acp → session/load 回放 session/update，
 * 收集并转换为 SDKMessage[]。
 *
 * 用于 session/getMessages 和 session resume 时的历史加载。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { toSDKMessage } from '../types'
import { createGooseConnection } from './client-connection'
import { convertSessionUpdate } from './converter'

export interface GooseHistoryResult {
  messages: SDKMessage[]
}

/**
 * 获取 Goose session 的完整历史消息。
 *
 * 启动临时 goose acp 进程 → initialize → session/load →
 * 收集所有 session/update → convert → toSDKMessage。
 *
 * 注意：此函数打开短生命周期连接，调用完成后自动清理。
 */
export async function getGooseHistory(
  extSessionId: string,
  workdir: string,
): Promise<GooseHistoryResult> {
  const { conn, proc, onUpdate } = await createGooseConnection(
    { provider: '', model: '', env: {} },
    workdir,
  )

  try {
    const messages: SDKMessage[] = []

    // 注册 session/update 回调收集历史
    onUpdate((update) => {
      const runtimeMessages = convertSessionUpdate(update)
      for (const rm of runtimeMessages) {
        messages.push(toSDKMessage(rm))
      }
    })

    // session/load 会回放所有历史消息
    await conn.loadSession({
      sessionId: extSessionId,
      cwd: workdir,
      mcpServers: [],
    })

    return { messages }
  } finally {
    proc.kill()
  }
}
