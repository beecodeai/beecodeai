/**
 * TaskEvent 格式化模块
 *
 * 把 TaskEvent（业务事件）转换成 Agent 能理解的提示词文本。
 *
 * 两种合并级别：
 *  - buildFirstPrompt：session 的第一批事件，前面拼上任务上下文（Markdown 头部）
 *  - formatBatch：后续批次，只拼接事件内容
 *  - formatTaskEvent：单事件格式化（上面两个共用），用 XML 标签包裹
 *
 * XML 写法（写法 C：属性 + CDATA）：
 *  - 短字段（time/title/repo/author 等）放属性，属性值用 escapeXml
 *  - 长 content（评论内容）用 CDATA 包裹，不需 escape
 *  - LLM 对 CDATA 内容识别能力强，避免属性值转义后中文夹 &lt; 难读
 *
 * isResume 标记：
 *  - FirstPromptContext.isResume 为 true 时，consumeEvents 跳过 buildFirstPrompt，
 *    因为 Agent 的对话历史已通过 SDK resume 完整恢复
 */

import { readFileSync } from 'node:fs'
import type { TaskEvent } from '../schemas/task-events'
import { extractAttachmentLinks, extractAttachmentRelpaths } from '../utils/markdown-attachments'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'
import { type EventDeliveryContext, formatMentionedDeliveryContext } from './event-delivery-context'
import type { OpeningHistoryOmission } from './opening-history-selector'
import type { AppliedTaskAgentChange } from './task-agent-changes'

const memoryMaintenancePrompt =
  typeof Bun === 'undefined'
    ? readFileSync(new URL('./memory-maintenance.md', import.meta.url), 'utf8')
    : (await import('./memory-maintenance.md', { with: { type: 'text' } })).default

function formatTime(ts: number): string {
  const date = new Date(ts)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  const hour = String(date.getHours()).padStart(2, '0')
  const minute = String(date.getMinutes()).padStart(2, '0')
  const second = String(date.getSeconds()).padStart(2, '0')

  return `${year}-${month}-${day} ${hour}:${minute}:${second}`
}

/** XML 属性值 escape：转义 5 个特殊字符 */
export function escapeAttr(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      case "'":
        return '&apos;'
      default:
        return c
    }
  })
}

/**
 * 格式化 author 属性值。
 *
 * - Human 始终保持既有 "boss" 投影；authorId 是 User ID，不按 Agent 身份解析
 * - System 始终显示 "system"
 * - Agent 显示名称和真实 id；若等于 selfAgentId 则追加 "(你)" 后缀
 */
function formatAgentIdentity(
  agentId: number,
  selfAgentId: number,
  agentNames?: ReadonlyMap<number, string>,
): string {
  const suffix = agentId === selfAgentId ? '(你)' : ''
  return `${agentNames?.get(agentId) ?? '未知 Agent'}（ID: ${agentId}）${suffix}`
}

function formatAuthor(
  event: TaskEvent,
  selfAgentId: number,
  agentNames?: ReadonlyMap<number, string>,
): string {
  if (event.authorType === 'human') return 'boss'
  if (event.authorType === 'system') return 'system'
  if (event.authorId !== null)
    return escapeAttr(formatAgentIdentity(event.authorId, selfAgentId, agentNames))
  return '未知 Agent'
}

/**
 * 格式化 Agent 身份数组为 XML 属性值（逗号分隔）。
 */
function formatAgentIds(
  ids: number[],
  selfAgentId: number,
  agentNames?: ReadonlyMap<number, string>,
): string {
  return escapeAttr(ids.map((id) => formatAgentIdentity(id, selfAgentId, agentNames)).join(', '))
}

function formatAgentChangeAttrs(
  changes: AppliedTaskAgentChange[],
  selfAgentId: number,
  agentNames?: ReadonlyMap<number, string>,
): string[] {
  const attrs: string[] = []
  const added: number[] = []
  const paused: number[] = []
  const resumed: number[] = []
  const removed: number[] = []
  for (const change of changes) {
    if (change.action === 'assign_agent') added.push(change.agentId)
    else if (change.action === 'pause_agent') paused.push(change.agentId)
    else if (change.action === 'resume_agent') resumed.push(change.agentId)
    else if (change.action === 'remove_agent') removed.push(change.agentId)
    else {
      attrs.push(
        `${change.role}-from="${change.fromAgentId === null ? '' : escapeAttr(formatAgentIdentity(change.fromAgentId, selfAgentId, agentNames))}"`,
        `${change.role}-to="${change.toAgentId === null ? '' : escapeAttr(formatAgentIdentity(change.toAgentId, selfAgentId, agentNames))}"`,
      )
    }
  }
  if (added.length > 0) attrs.push(`added="${formatAgentIds(added, selfAgentId, agentNames)}"`)
  if (paused.length > 0) attrs.push(`paused="${formatAgentIds(paused, selfAgentId, agentNames)}"`)
  if (resumed.length > 0)
    attrs.push(`resumed="${formatAgentIds(resumed, selfAgentId, agentNames)}"`)
  if (removed.length > 0)
    attrs.push(`removed="${formatAgentIds(removed, selfAgentId, agentNames)}"`)
  return attrs
}

function formatInlineAgentChanges(
  changes: AppliedTaskAgentChange[] | undefined,
  selfAgentId: number,
  agentNames?: ReadonlyMap<number, string>,
): string {
  if (!changes || changes.length === 0) return ''
  return `<agent-changes ${formatAgentChangeAttrs(changes, selfAgentId, agentNames).join(' ')} />`
}

/**
 * CDATA 包裹：内部内容不需 escape。
 * 内容含 ]]> 时拆成两段 CDATA（XML 标准做法），避免提前结束。
 */
export function cdata(s: string): string {
  return `<![CDATA[${s.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`
}

/**
 * 构建 attachment 路径映射节点。
 *
 * 投递给 Agent 时，评论原文（CDATA）保持原始 `mention://attachment/` 链接不动——markdown 语法不被
 * 破坏，且与 DB 存储一致，避免 Agent 把"resolve 后的格式"误当成引用格式模仿回写（历史教训：
 * 旧实现把 `(file: /abs/path)` 内联追加进原文，既破坏 `](url)` 链接，又制造认知错位）。
 *
 * 绝对路径以独立的 `<attachment-paths>` 节点给出，供 Agent 用 Read 工具读取附件。
 * 用 markdown AST 提取（extractAttachmentRelpaths），只识别真正的链接/图片，跳过代码块。
 * 不校验文件是否存在（由上游保证引用有效）。无 mention://attachment/ 链接时返回空串。
 */
function buildAttachmentPathsNode(
  content: string,
  attachmentPaths?: Readonly<Record<string, AttachmentDelivery>>,
): string {
  const relpaths = extractAttachmentRelpaths(content)
  if (relpaths.length === 0) return ''
  const lines = relpaths.map((rp) => {
    const ref = `mention://attachment/${rp}`
    const delivery = attachmentPaths?.[ref]
    if (!delivery) throw new Error(`Missing materialized attachment path for ${ref}`)
    if (typeof delivery === 'string') return `${ref} → ${delivery}`
    if (delivery.path) return `${ref} → ${delivery.path}`
    if (delivery.error) return `${ref} → 不可用：${delivery.error}`
    throw new Error(`Missing materialized attachment result for ${ref}`)
  })
  return `\n<attachment-paths>\n${lines.join('\n')}\n</attachment-paths>`
}

function buildTemporaryCredentialsNode(
  content: string,
  attachmentPaths?: Readonly<Record<string, AttachmentDelivery>>,
): string {
  const links = extractAttachmentLinks(content).filter(({ relpath }) => {
    const delivery = attachmentPaths?.[`mention://attachment/${relpath}`]
    return typeof delivery !== 'string' && delivery?.isTemporaryCredential === true
  })
  if (links.length === 0) return ''
  const lines = links.map(({ relpath, label }) => {
    const ref = `mention://attachment/${relpath}`
    const delivery = attachmentPaths?.[ref]
    if (!delivery) throw new Error(`Missing materialized attachment path for ${ref}`)
    const filename = label || relpath.split('/').pop() || relpath
    const path = typeof delivery === 'string' ? delivery : (delivery.path ?? '')
    return `<file name="${escapeAttr(filename)}" path="${escapeAttr(path)}"/>`
  })
  return `\n<temporary-credential>\n${lines.join('\n')}\n临时凭证仅在本任务内使用，任务关闭后自动删除。禁止将内容写入代码、日志，或提交到代码库。\n</temporary-credential>`
}

/**
 * 构建 mention-targets 节点：列出这条评论/阶段评论明确 @ 的 agent。
 *
 * CDATA 原文不动，@ 关系作为独立 sibling 节点给出（和 <attachment-paths> 同款：
 * 派生信息走 sibling 节点，元数据走属性）。沿用 formatAgentIds 的 `(你)` 后缀
 * 标记当前 agent——agent 扫一眼列表就知道"@ 的是不是我"。
 *
 * 四态：
 *  - @ 了当前 agent：列表含 `(你)` → 必须回复/行动
 *  - @ 了别人没 @ 当前：列表无 `(你)` → 不抢对方分工，涉及自己可澄清
 *  - 没 @ 任何 agent + 单 Agent 任务：渲染为 `{selfAgentId}(你)` → 隐式 @ 唯一 agent，
 *    与 reply-reminder STRONG 分类一致，消除信号矛盾
 *  - 没 @ 任何 agent + 多 Agent 任务：`未 @ 任何人` → 按分工/上下文/SOFT 提醒判断
 *
 * 设计：只给事实（@ 了谁），但"单 Agent 时 Boss 没 @ 任何人是因为没必要"这个
 * 关系事实也需要正确传递——否则 Agent 看到"未 @ 任何人" + 提示词说"按上下文判断"
 * 会得出"可以不回复"的错误结论，与 reply-reminder 的 STRONG 提醒矛盾。
 */
function buildMentionTargetsNode(
  content: string,
  selfAgentId: number,
  isSoleAgent = false,
  agentNames?: ReadonlyMap<number, string>,
): string {
  const ids = extractMentionedAgentIds(content)
  if (ids.length === 0) {
    if (isSoleAgent) {
      return `\n<mention-targets>${escapeAttr(formatAgentIdentity(selfAgentId, selfAgentId, agentNames))}</mention-targets>`
    }
    return '\n<mention-targets>未 @ 任何人</mention-targets>'
  }
  return `\n<mention-targets>${formatAgentIds(ids, selfAgentId, agentNames)}</mention-targets>`
}

/**
 * 跨任务评论标识。当 authorTaskId 与事件所在 taskId 不同时，
 * 返回 `from-task="xxx"` 属性，让 Agent 知道该评论来自哪个任务。
 */
function formatAuthorTaskAttr(event: TaskEvent): string {
  if (event.authorTaskId && event.authorTaskId !== event.taskId) {
    return `from-task="${escapeAttr(String(event.authorTaskId))}"`
  }
  return ''
}

/**
 * 格式化单个 TaskEvent 为 XML 提示词文本。
 *
 * @param event 业务事件
 * @param selfAgentId 当前 session 的 agentId；author 属性与 agent id 数组中
 *                    等于此值时追加 "(你)" 后缀以强化自身识别
 */
export function formatTaskEvent(
  event: TaskEvent,
  selfAgentId: number,
  isSoleAgent = false,
  attachmentPaths?: Readonly<Record<string, AttachmentDelivery>>,
  agentNames?: ReadonlyMap<number, string>,
): string {
  const time = formatTime(event.createdAt)
  const author = formatAuthor(event, selfAgentId, agentNames)
  const id = escapeAttr(String(event.id))

  switch (event.type) {
    case 'task_created': {
      return `<task-created id="${id}" author="${author}" time="${escapeAttr(time)}" />`
    }

    case 'agents_updated': {
      const attrs: string[] = [
        `id="${id}"`,
        `author="${author}"`,
        ...formatAgentChangeAttrs(event.changes, selfAgentId, agentNames),
      ]
      attrs.push(`time="${escapeAttr(time)}"`)
      return `<agents-updated ${attrs.join(' ')} />`
    }

    case 'task_closed':
      return `<task-closed id="${id}" author="${author}" time="${escapeAttr(time)}" />`

    case 'task_reopened':
      return `<task-reopened id="${id}" author="${author}" time="${escapeAttr(time)}" />`

    case 'comment': {
      const content = event.content || ''
      const pathsNode = buildAttachmentPathsNode(content, attachmentPaths)
      const temporaryCredentialsNode = buildTemporaryCredentialsNode(content, attachmentPaths)
      const mentionTargetsNode = buildMentionTargetsNode(
        content,
        selfAgentId,
        isSoleAgent,
        agentNames,
      )
      const authorTaskAttr = formatAuthorTaskAttr(event)
      const authorTaskAttrPart = authorTaskAttr ? ` ${authorTaskAttr}` : ''
      const body = `<content>${cdata(content)}</content>${formatInlineAgentChanges(event.agentChanges, selfAgentId, agentNames)}`
      const tag =
        event.authorType === 'human'
          ? 'boss-comment'
          : event.authorType === 'system'
            ? 'system-notification'
            : 'agent-comment'
      return `<${tag} id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${body}</${tag}>${pathsNode}${temporaryCredentialsNode}${mentionTargetsNode}`
    }

    case 'auto_follow_up':
    case 'pull_request_merged': {
      const content = event.content || ''
      const pathsNode = buildAttachmentPathsNode(content, attachmentPaths)
      const temporaryCredentialsNode = buildTemporaryCredentialsNode(content, attachmentPaths)
      const mentionTargetsNode = buildMentionTargetsNode(
        content,
        selfAgentId,
        isSoleAgent,
        agentNames,
      )
      const authorTaskAttr = formatAuthorTaskAttr(event)
      // attr 由调用方显式拼空格，formatAuthorTaskAttr 返回纯属性不带前导空格
      const authorTaskAttrPart = authorTaskAttr ? ` ${authorTaskAttr}` : ''
      if (event.authorType === 'human') {
        return `<boss-comment id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</boss-comment>${pathsNode}${temporaryCredentialsNode}${mentionTargetsNode}`
      }
      if (event.authorType === 'system') {
        return `<system-notification id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</system-notification>${pathsNode}${temporaryCredentialsNode}${mentionTargetsNode}`
      }
      // history 回放的自己评论作为上下文保留（正常渲染为 agent-comment）
      return `<agent-comment id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</agent-comment>${pathsNode}${temporaryCredentialsNode}${mentionTargetsNode}`
    }

    case 'tasks_linked':
      return `<tasks-linked id="${id}" author="${author}" related="${escapeAttr(String(event.relatedTaskId))}" time="${escapeAttr(time)}" />`

    case 'workflow_action': {
      const authorTaskAttr = formatAuthorTaskAttr(event)
      const attrs = [
        `id="${id}"`,
        `author="${author}"`,
        `action="${escapeAttr(event.workflowAction)}"`,
        `old="${escapeAttr(event.oldStage)}"`,
        `new="${escapeAttr(event.newStage)}"`,
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      const body = `<content>${cdata(event.content)}</content>${formatInlineAgentChanges(event.agentChanges, selfAgentId, agentNames)}`
      const formatted =
        event.content || event.agentChanges?.length
          ? `<workflow-action ${attrs.join(' ')}>${body}</workflow-action>${buildAttachmentPathsNode(event.content, attachmentPaths)}${buildTemporaryCredentialsNode(event.content, attachmentPaths)}${buildMentionTargetsNode(event.content, selfAgentId, isSoleAgent, agentNames)}`
          : `<workflow-action ${attrs.join(' ')} />`
      if (event.newStage !== 'done') return formatted
      return `${formatted}\n<memory-maintenance>${cdata(memoryMaintenancePrompt)}</memory-maintenance>`
    }

    case 'child_event': {
      const attrs = [
        `id="${id}"`,
        `author="${author}"`,
        `related="${escapeAttr(String(event.relatedTaskId))}"`,
        `action="${escapeAttr(event.workflowAction)}"`,
        `old="${escapeAttr(event.oldStage)}"`,
        `new="${escapeAttr(event.newStage)}"`,
        `time="${escapeAttr(time)}"`,
      ]
      // content 里只有 task 引用、无 agent @，不拼 mention-targets，避免被渲染成「未 @ 任何人」
      return `<child-event ${attrs.join(' ')}>${cdata(event.content)}</child-event>`
    }

    case 'reaction':
      // 轻回复不产 mention-targets：它是挂在被回复事件上的轻量标记，不构成回复义务。
      return `<reaction id="${id}" author="${author}" event-id="${escapeAttr(String(event.reactionToEventId))}" time="${escapeAttr(time)}">${cdata(event.content)}</reaction>`

    case 'task_triggered':
      return `<task-triggered id="${id}" author="${author}" time="${escapeAttr(time)}" />`

    default:
      throw new Error(`Unsupported Task Event type: ${(event as { type: string }).type}`)
  }
}

/** 合并一批事件为一个字符串（事件之间用空行分隔） */
export function formatBatch(
  events: TaskEvent[],
  selfAgentId: number,
  isSoleAgent = false,
  attachmentPaths?: Readonly<Record<string, AttachmentDelivery>>,
  deliveryContext?: EventDeliveryContext,
  omissions: readonly OpeningHistoryOmission[] = [],
): string {
  const formatted: string[] = []
  let omissionIndex = 0
  const sortedOmissions = [...omissions].sort((left, right) => left.fromId - right.fromId)
  for (const event of events) {
    while (
      omissionIndex < sortedOmissions.length &&
      sortedOmissions[omissionIndex]!.fromId < event.id
    ) {
      const omission = sortedOmissions[omissionIndex++]!
      formatted.push(
        `<task-events-omitted from-id="${escapeAttr(String(omission.fromId))}" to-id="${escapeAttr(String(omission.toId))}" count="${escapeAttr(String(omission.count))}" />`,
      )
    }
    {
      const rendered = formatTaskEvent(
        event,
        selfAgentId,
        isSoleAgent,
        attachmentPaths,
        deliveryContext?.agentNames,
      )
      const content = 'content' in event ? event.content : ''
      const extra = formatMentionedDeliveryContext(content, deliveryContext)
      formatted.push(extra ? `${rendered}\n${extra}` : rendered)
    }
  }
  while (omissionIndex < sortedOmissions.length) {
    const omission = sortedOmissions[omissionIndex++]!
    formatted.push(
      `<task-events-omitted from-id="${escapeAttr(String(omission.fromId))}" to-id="${escapeAttr(String(omission.toId))}" count="${escapeAttr(String(omission.count))}" />`,
    )
  }
  return formatted.join('\n\n')
}
export type AttachmentDelivery =
  | string
  | {
      path?: string
      error?: string
      isTemporaryCredential?: boolean
    }
