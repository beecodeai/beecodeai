/**
 * system 消息处理器 — V4 seq-based IDs
 *
 * 只创建面向用户可见的 SystemBlock：
 * - notification / status → 系统通知
 * - init → 会话初始化信息
 * - unknown_content → 未识别的 contentType 消息（完整保留用于排查）
 *
 * 内部事件：
 * - task_started → tool 启动已在 ToolUseBlock 展示，不重复创建 UI block
 * - task_notification → codebuddy runtime 的 tool 执行结果，回填 ToolUseBlock
 */
import type { SessionData, StateMachineContext } from '@/services/chat-agent-data.js'
import { resolveToolResult } from '../helpers.js'

export function handleSystemMessage(
  msg: Record<string, unknown>,
  session: SessionData,
  _ctx: StateMachineContext,
): void {
  const seq = msg._seq as number | undefined
  const subtype = msg.subtype as string | undefined

  // task_notification: codebuddy runtime 的 tool 执行结果通道
  // → 回填 ToolUseBlock（替代 user.tool_result），不额外创建 SystemBlock
  if (subtype === 'task_notification') {
    const toolUseId = msg.tool_use_id as string | undefined
    if (toolUseId) {
      const result =
        (msg.summary as string) || (msg.status as string) || JSON.stringify(msg, null, 2)
      resolveToolResult(session.blocks, toolUseId, result, msg.status === 'failed')
    }
    return
  }

  // task_started: tool 启动通知，ToolUseBlock 已展示，不重复
  if (subtype === 'task_started') {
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
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'info',
      headline: text,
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
    })
    return
  }

  const headline = subtype ? `${msg.type}/${subtype}` : (msg.type as string)
  session.blocks.push({
    type: 'system',
    id: `sys:${seq!}`,
    variant: 'info',
    headline,
  })
}
