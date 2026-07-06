/**
 * Goose session 历史查询
 *
 * 通过短生命周期 goose acp → session/load 回放 session/update，
 * 经 ChunkAggregator 聚合后转换为 SDKMessage[]。
 *
 * 用于 session/getMessages。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { toSDKMessage } from '../types'
import { ChunkAggregator } from './chunk-aggregator'
import { createGooseConnection } from './client-connection'

export interface GooseHistoryResult {
  messages: SDKMessage[]
}

/**
 * 获取 Goose session 的完整历史消息。
 *
 * 启动临时 goose acp 进程 → initialize → session/load →
 * 所有 session/update 经 ChunkAggregator 聚合 → SDKMessage[]。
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
    const aggregator = new ChunkAggregator()

    onUpdate((update) => {
      aggregator.put(update)
    })

    await conn.loadSession({
      sessionId: extSessionId,
      cwd: workdir,
      mcpServers: [],
    })

    // session/load 完成后 flush 缓冲 → 产出完整 messages
    aggregator.flush()
    const messages: SDKMessage[] = aggregator.drain().map(toSDKMessage)

    return { messages }
  } finally {
    proc.kill()
  }
}
