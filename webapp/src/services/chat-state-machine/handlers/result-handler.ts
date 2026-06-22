/**
 * result 消息处理器
 *
 * success → 若已有 assistantResponse 则标记 complete；没有则不创建空响应。
 * error_* → 始终创建 assistantResponse 并追加错误文本块（错误必须对用户可见）。
 *
 * isStreaming 不在这里管理 — 由 chat-stream.ts 的 cleanupStreamState 唯一负责。
 */
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import { ensureAssistantResponse, getCurrentTurn, nextId } from '../helpers.js'

export function handleResultMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  ctx: StateMachineContext,
): void {
  const subtype = msg.subtype as string
  session.statusText = null

  const turn = getCurrentTurn(session)
  if (!turn) return

  if (subtype === 'success') {
    // 若没有 assistant 内容（例如 noop / interrupt 紧跟 user），不创建空 AR
    if (!turn.assistantResponse) return
    turn.assistantResponse.status = 'complete'
    turn.assistantResponse.completedAt = Date.now()
    return
  }

  if (subtype === 'error_during_execution') {
    // 用户中断，非错误。创建 AR 承载 [已中断] 标记
    const response = ensureAssistantResponse(turn, session, ctx)
    response.status = 'complete'
    response.completedAt = Date.now()
    response.blocks.push({
      type: 'text',
      id: nextId(ctx, 'blk'),
      content: '\n\n*[已中断]*',
    })
    return
  }

  // error_*：错误必须对用户可见，需要 AR 承载错误块
  const response = ensureAssistantResponse(turn, session, ctx)
  response.status = 'error'
  response.completedAt = Date.now()
  const errors = msg.errors as string[] | undefined
  const errText = errors?.join('\n') || '执行出错'
  response.blocks.push({
    type: 'text',
    id: nextId(ctx, 'blk'),
    content: `❌ **${subtype}**\n${errText}`,
  })
}
