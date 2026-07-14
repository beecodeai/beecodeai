/**
 * system 消息处理器 — V4 seq-based IDs
 *
 * 创建面向用户可见的 SystemBlock：
 * - notification / status → 系统通知
 * - init → 会话初始化信息
 * - unknown_content → 未识别的 contentType 消息（完整保留用于排查）
 *
 * 其余 subtype 走通用 fallback，创建带 headline 的 SystemBlock。
 * 不区分 runtime —— 所有未识别的系统消息都展示，不丢数据。
 */
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import type { SubagentBlock } from '@/types/chat.js'
import { findSubagentIndex } from '../helpers.js'

function handleTaskProgress(msg: Record<string, unknown>, session: SessionData, seq: number): void {
  const toolUseId = msg.tool_use_id as string | undefined
  const description = (msg.description as string) || '子代理正在工作'
  const usage = msg.usage as Record<string, unknown> | undefined
  const toolUses = usage?.tool_uses as number | undefined
  const durationMs = usage?.duration_ms as number | undefined

  if (toolUseId) {
    const index = findSubagentIndex(session.blocks, toolUseId)
    if (index >= 0) {
      const subagent = session.blocks[index] as SubagentBlock
      subagent.progress = {
        description,
        toolName: msg.last_tool_name as string | undefined,
        toolUses: typeof toolUses === 'number' ? toolUses : 0,
        durationMs: typeof durationMs === 'number' ? durationMs : 0,
      }
      return
    }
  }

  // 异常关联不能静默丢弃：保留完整原始事件供用户和诊断排查。
  session.blocks.push({
    type: 'system',
    id: `sys:${seq}`,
    variant: 'info',
    headline: `子代理进度 · ${description}`,
    detail: JSON.stringify(msg, null, 2),
  })
}

export function handleSystemMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const seq = msg._seq as number | undefined
  const subtype = msg.subtype as string | undefined

  if (subtype === 'task_progress') {
    handleTaskProgress(msg, session, seq!)
    return
  }

  // unknown_content: HTTP 加载时未识别的 contentType 消息（完整保留便于排查）
  if (subtype === 'unknown_content') {
    const contentType = (msg.contentType as string) || 'unknown'
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'warning',
      headline: `未知消息类型: ${contentType}`,
      detail: (msg.content as string) || JSON.stringify(msg, null, 2),
    })
    return
  }

  if (subtype === 'notification' || subtype === 'status') {
    const text =
      (msg.message as string) || (msg.status as string) || (msg.text as string) || subtype
    // stop-hook-error / immediate 级别通知 → warning
    const key = msg.key as string | undefined
    const priority = msg.priority as string | undefined
    const isWarning = priority === 'immediate' || (key != null && /error/i.test(key))
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: isWarning ? 'warning' : 'info',
      headline: text,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  if (subtype === 'init') {
    const model = (msg.model as string) || 'unknown'
    const cwd = (msg.cwd as string) || ''
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'info',
      headline: `会话初始化 · ${model} · ${cwd}`,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  const headline = subtype ? `${msg.type}/${subtype}` : (msg.type as string)
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: 'info',
    headline,
    detail: JSON.stringify(msg, null, 2),
  })
}
