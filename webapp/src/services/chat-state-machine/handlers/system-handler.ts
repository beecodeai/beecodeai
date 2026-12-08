/**
 * system 消息处理器 — V4 seq-based IDs
 *
 * 创建面向用户可见的 SystemBlock：
 * - notification / status → 系统通知
 * - init → 会话初始化信息
 * - context_compaction → 引擎完成一次上下文压缩（统一标记，各 runtime 归一）
 * - unknown_content → 未注册事件的系统事件兜底（完整保留用于排查）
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
  const durationMs = usage?.durationMs as number | undefined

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

  // unknown_content: 未注册事件的系统事件兜底（完整保留便于排查）
  if (subtype === 'unknown_content') {
    const contentType = (msg.contentType as string) || 'unknown'
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'info',
      headline: `系统事件：${contentType}`,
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
      headline: `对话初始化 · ${model} · ${cwd}`,
      detail: JSON.stringify(msg, null, 2),
    })
    return
  }

  // 转后台的命令结束时，daemon 把扩展的 custom message 投影成系统消息。
  // 卡片本身是静态的，这里不更新卡片，只在会话里追加一条结束记录。
  if (subtype === 'bash_background_finished') {
    const status = msg.status as string | undefined
    const exitCode = typeof msg.exitCode === 'number' ? msg.exitCode : undefined
    const command = typeof msg.command === 'string' ? msg.command : ''
    const outputPath = typeof msg.outputPath === 'string' ? msg.outputPath : ''
    let headline: string
    if (status === 'timed_out') {
      headline = '后台任务已终止 · 超过时限'
    } else if (status === 'killed') {
      headline = '后台任务已终止 · 退出码 ' + String(exitCode ?? '未知')
    } else {
      headline = '后台任务结束 · 退出码 ' + String(exitCode ?? '未知')
    }
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'info',
      headline,
      detail: [command ? `命令：${command}` : '', outputPath ? `输出：${outputPath}` : '']
        .filter(Boolean)
        .join('\n'),
    })
    return
  }

  // 上下文压缩完成：所有 runtime 归一后的稳定标记，给用户可读文案。
  // 每次完成的压缩只落一条；start/summary/prune、失败/取消不产此标记。
  if (subtype === 'context_compaction') {
    session.compactionCount += 1
    session.blocks.push({
      type: 'system',
      id: `sys:${seq!}`,
      variant: 'info',
      headline: '上下文已压缩',
      detail: '引擎已完成一次上下文压缩，较早的历史消息已被摘要替换。',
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
