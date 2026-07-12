/**
 * result 消息处理器 — V4
 *
 * result 不再是 turn 结束信号——转为 SystemBlock 展示。
 */

import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'

export function handleResultMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const isError = msg.is_error === true
  const resultText = msg.result as string | undefined
  const terminalReason = msg.terminal_reason as string | undefined

  if (isError) {
    // API error
    session.blocks.push({
      type: 'system',
      id: `sys-${Date.now()}`,
      variant: 'error',
      headline: resultText || 'API 调用失败',
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  // Success
  const duration = msg.duration_ms ? ` · ${Math.round((msg.duration_ms as number) / 1000)}s` : ''
  const turns = msg.num_turns ? ` · ${msg.num_turns} turns` : ''
  const interrupted = terminalReason === 'aborted_streaming' || terminalReason === 'aborted_tools'

  if (interrupted) {
    session.blocks.push({
      type: 'system',
      id: `sys-${Date.now()}`,
      variant: 'warning',
      headline: '已中断',
    })
    return
  }

  const headline = resultText
    ? resultText.length > 200
      ? `${resultText.slice(0, 200)}...`
      : resultText
    : `Turn 完成${duration}${turns}`

  session.blocks.push({
    type: 'system',
    id: `sys-${Date.now()}`,
    variant: 'info',
    headline,
    detail: JSON.stringify(msg, null, 2),
  })
}
