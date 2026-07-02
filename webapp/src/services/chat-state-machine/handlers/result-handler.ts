/**
 * result 消息处理器
 *
 * success + is_error:false → 正常完成，若已有 assistantResponse 则标记 complete
 * success + is_error:true  → Claude SDK API 错误（badkey/badmodel 等），显示 API 错误文本
 * error_during_execution    → 通过 terminal_reason 区分类别：
 *   - aborted_streaming / aborted_tools → 用户主动中断 → 显示 [已中断]
 *   - 其他 / undefined（daemon 注入的 API 错误）→ 显示实际错误文本
 * error_* 其他              → 显示错误
 *
 * isStreaming 不在这里管理。
 */
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import { ensureAssistantResponse, getCurrentTurn, nextId } from '../helpers.js'

/** Claude SDK TerminalReason 枚举中表示"用户中断"的值 */
const INTERRUPT_REASONS = new Set(['aborted_streaming', 'aborted_tools'])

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
    if (msg.is_error === true) {
      // Claude SDK API 错误：subtype=success + is_error=true
      // （实测 badkey→502, badmodel→400 均走此路径）
      const resultText = msg.result as string | undefined
      const errText = resultText || 'API 调用失败'
      const response = ensureAssistantResponse(turn, session, ctx)
      response.status = 'error'
      response.completedAt = Date.now()
      response.blocks.push({
        type: 'text',
        id: nextId(ctx, 'blk'),
        content: `❌ **API Error**\n${errText}`,
      })
      return
    }

    // Codex/OpenCode 用户中断：daemon interrupted 类型映射为 success +
    // terminal_reason=aborted_streaming。与 Claude SDK 中断（error_during_execution
    // + aborted_streaming）统一前端表现为 *[已中断]*。
    const terminalReason = msg.terminal_reason as string | undefined
    if (terminalReason && INTERRUPT_REASONS.has(terminalReason)) {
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

    // 正常完成：若没有 assistant 内容（例如 noop），不创建空 AR
    if (!turn.assistantResponse) return
    turn.assistantResponse.status = 'complete'
    turn.assistantResponse.completedAt = Date.now()
    return
  }

  if (subtype === 'error_during_execution') {
    const terminalReason = msg.terminal_reason as string | undefined
    if (terminalReason && INTERRUPT_REASONS.has(terminalReason)) {
      // Claude SDK 用户中断：aborted_streaming / aborted_tools
      const response = ensureAssistantResponse(turn, session, ctx)
      response.status = 'complete'
      response.completedAt = Date.now()
      response.blocks.push({
        type: 'text',
        id: nextId(ctx, 'blk'),
        content: '\n\n*[已中断]*',
      })
    } else {
      // daemon 注入的 API 错误（terminal_reason undefined）或 Claude SDK 其他错误
      const errors = msg.errors as string[] | undefined
      const resultText = msg.result as string | undefined
      const errText = errors?.join('\n') || resultText || '执行出错'
      const response = ensureAssistantResponse(turn, session, ctx)
      response.status = 'error'
      response.completedAt = Date.now()
      response.blocks.push({
        type: 'text',
        id: nextId(ctx, 'blk'),
        content: `❌ **${subtype}**\n${errText}`,
      })
    }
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
