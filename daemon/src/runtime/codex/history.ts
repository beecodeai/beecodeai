/**
 * Codex 历史查询 — app-server thread/read 封装
 *
 * 用于 session/getMessages handler 的 codex 路由。
 * 创建短期 app-server 客户端，调 thread/read 拿完整历史，
 * 将 ThreadItem[] → RuntimeMessage[] → SDKMessage[] 返回。
 *
 * 已知限制：codex-app-server 不持久化 turn 失败信息——API 错误（401/404）的 turn，
 * thread.read 返回 status="completed"、error=null、items 只含 user（无 assistant、无 error）。
 * 因此失败 turn 的 result-error 无法从 history 读取，前端只能通过实时 WS 看到。
 * 要支持历史可读，需 daemon 自建错误持久化层（TODO: 待评估是否实现）。
 */

import { Writable } from 'node:stream'

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { toSDKMessage } from '../types'
import { type AppServerThreadItem, convertThreadItem } from './message-mapper'

// ─── 延迟导入 codex-app-server-client（避免 session-lifecycle 不必要加载）───

interface CodexHistoryResult {
  messages: SDKMessage[]
}

/**
 * 通过 app-server thread/read 获取 Codex session 历史。
 *
 * @param threadId — Codex thread ID（即 sessions.runtime_session_id）
 * @returns SDKMessage 数组（历史消息，按 turn 顺序排列）
 */
export async function getCodexHistory(threadId: string): Promise<CodexHistoryResult> {
  // 延迟 import，避免 Claude 路径加载 app-server 依赖
  const { createClient } = await import('codex-app-server-client')

  // stderr hook：与 CodexRuntime 对齐，捕获 app-server 子进程错误输出
  const stderr = new Writable({
    write(
      chunk: Buffer | string,
      _encoding: string,
      callback: (error?: Error | null) => void,
    ): void {
      const text = String(chunk).replace(/\n$/, '')
      for (const line of text.split('\n')) {
        if (line) console.error(`[codex:history:stderr] ${line}`)
      }
      callback()
    },
  })

  const client = await createClient({
    clientInfo: { name: 'beecodeai-daemon', version: '0.1.0' },
    stderr,
  })

  try {
    const { thread } = await client.thread.read({
      threadId,
      includeTurns: true,
    })

    const messages: SDKMessage[] = []

    // 遍历所有 turn，转换所有 item → SDKMessage
    for (const turn of thread.turns) {
      if (!turn.items) continue
      for (const item of turn.items) {
        const rms = convertThreadItem(item as AppServerThreadItem)
        for (const rm of rms) {
          messages.push(toSDKMessage(rm))
        }
      }
    }

    return { messages }
  } finally {
    await client.close()
  }
}
