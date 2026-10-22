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
import { extractMentionedAgentIds } from '../utils/markdown-mentions'
import { type EventDeliveryContext, formatMentionedDeliveryContext } from './event-delivery-context'
import type { OpeningHistoryOmission } from './opening-history-selector'
import type { AppliedTaskAgentChange } from './task-agent-changes'
import { workflowActionLabel } from './task-workflow'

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
 * 通用身份渲染。
 *
 * - 普通引用（默认）：`[名称](mention://<kind>/<id>)`，可点击但不通知/不分配
 * - at=true：`[@名称](...)`，只用于 <mention-targets>（真正 @ 了你）
 * - id === selfAgentId（仅 agent）时追加 `(你)`
 * - 名称找不到：`未知 Agent` / `未知用户`
 */
function formatIdentity(
  kind: 'agent' | 'user',
  id: number,
  selfAgentId: number,
  names?: ReadonlyMap<number, string>,
  at = false,
): string {
  const suffix = kind === 'agent' && id === selfAgentId ? '(你)' : ''
  const label = names?.get(id) ?? (kind === 'agent' ? '未知 Agent' : '未知用户')
  return `[${at ? '@' : ''}${label}](mention://${kind}/${id})${suffix}`
}

/**
 * 格式化任务引用：`[标题](mention://task/<id>)`。
 *
 * 标题缺失（旧 Server 未下发 taskIdentities，或标题为空）时退化为「未知任务」，
 * 链接仍带 id，保证可定位；与 Agent/用户引用的兜底策略一致。
 */
function formatTaskReference(taskId: number, taskTitles?: ReadonlyMap<number, string>): string {
  const title = taskTitles?.get(taskId)?.trim()
  return `[${title || '未知任务'}](mention://task/${taskId})`
}

/**
 * 格式化 author 属性值。
 *
 * - 用户：`[姓名](mention://user/<id>)`；是当前负责人/创建者时追加 `(负责人)`/`(创建者)`
 * - System：`system`
 * - Agent：`[名称](mention://agent/<id>)`；等于 selfAgentId 时追加 `(你)`
 */
function formatAuthor(
  event: TaskEvent,
  selfAgentId: number,
  ctx?: Pick<EventDeliveryContext, 'agentNames' | 'userNames' | 'ownerUserId' | 'creatorUserId'>,
): string {
  if (event.authorType === 'user') {
    // user 的 authorId 类型可空（server Author）；无 id 时不给链接、不加标记
    if (event.authorId === null) return '未知用户'
    const marks = [
      event.authorId === ctx?.ownerUserId ? '负责人' : '',
      event.authorId === ctx?.creatorUserId ? '创建者' : '',
    ].filter(Boolean)
    const suffix = marks.length > 0 ? `(${marks.join('、')})` : ''
    const name = ctx?.userNames?.get(event.authorId)
    return escapeAttr(`[${name ?? '未知用户'}](mention://user/${event.authorId})${suffix}`)
  }
  if (event.authorType === 'system') return 'system'
  if (event.authorId !== null)
    return escapeAttr(formatIdentity('agent', event.authorId, selfAgentId, ctx?.agentNames))
  return '未知 Agent'
}

/**
 * 格式化 Agent 身份数组为 XML 属性值（逗号分隔）。
 */
function formatAgentIds(
  ids: number[],
  selfAgentId: number,
  agentNames?: ReadonlyMap<number, string>,
  at = false,
): string {
  return escapeAttr(
    ids.map((id) => formatIdentity('agent', id, selfAgentId, agentNames, at)).join(', '),
  )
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
        `${change.role}-from="${change.fromAgentId === null ? '' : escapeAttr(formatIdentity('agent', change.fromAgentId, selfAgentId, agentNames))}"`,
        `${change.role}-to="${change.toAgentId === null ? '' : escapeAttr(formatIdentity('agent', change.toAgentId, selfAgentId, agentNames))}"`,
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
 * 构建 mention-targets 节点：列出这条评论/阶段评论明确 @ 的 agent。
 *
 * CDATA 原文不动，@ 关系作为独立 sibling 节点给出（派生信息走 sibling 节点，元数据走属性）。
 * 沿用 formatAgentIds 的 `(你)` 后缀
 * 标记当前 agent——agent 扫一眼列表就知道"@ 的是不是我"。
 *
 * 四态：
 *  - @ 了当前 agent：列表含 `(你)` → 必须回复/行动
 *  - @ 了别人没 @ 当前：列表无 `(你)` → 不抢对方分工，涉及自己可澄清
 *  - 没 @ 任何 agent + 单 Agent 任务：渲染为 `{selfAgentId}(你)` → 隐式 @ 唯一 agent，
 *    与 reply-reminder STRONG 分类一致，消除信号矛盾
 *  - 没 @ 任何 agent + 多 Agent 任务：`未 @ 任何人` → 按分工/上下文/SOFT 提醒判断
 *
 * 设计：只给事实（@ 了谁），但"单 Agent 时用户没 @ 任何人是因为没必要"这个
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
      return `\n<mention-targets>${escapeAttr(formatIdentity('agent', selfAgentId, selfAgentId, agentNames, true))}</mention-targets>`
    }
    return '\n<mention-targets>未 @ 任何人</mention-targets>'
  }
  return `\n<mention-targets>${formatAgentIds(ids, selfAgentId, agentNames, true)}</mention-targets>`
}

/**
 * 跨任务评论标识。当 authorTaskId 与事件所在 taskId 不同时，
 * 返回 `from-task="[标题](mention://task/<id>)"` 属性，让 Agent 知道该评论来自哪个任务。
 */
function formatAuthorTaskAttr(
  event: TaskEvent,
  userContext?: Pick<EventDeliveryContext, 'taskTitles'>,
): string {
  if (event.authorTaskId && event.authorTaskId !== event.taskId) {
    return `from-task="${escapeAttr(formatTaskReference(event.authorTaskId, userContext?.taskTitles))}"`
  }
  return ''
}

/**
 * 格式化单个 TaskEvent 为 XML 提示词文本。
 *
 * @param event 业务事件
 * @param selfAgentId 当前 session 的 agentId；author 属性与 agent id 数组中
 *                    等于此值时追加 "(你)" 后缀以强化自身识别
 * @param userContext 投递上下文；提供 agent/user 名称、任务标题与当前负责人/创建者 id
 */
export function formatTaskEvent(
  event: TaskEvent,
  selfAgentId: number,
  isSoleAgent = false,
  userContext?: Pick<
    EventDeliveryContext,
    'agentNames' | 'userNames' | 'taskTitles' | 'ownerUserId' | 'creatorUserId'
  >,
): string {
  const time = formatTime(event.createdAt)
  const author = formatAuthor(event, selfAgentId, userContext)
  const id = escapeAttr(String(event.id))

  switch (event.type) {
    case 'task_created': {
      return `<task-created id="${id}" author="${author}" time="${escapeAttr(time)}" />`
    }

    case 'agents_updated': {
      const attrs: string[] = [
        `id="${id}"`,
        `author="${author}"`,
        ...formatAgentChangeAttrs(event.changes, selfAgentId, userContext?.agentNames),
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
      const mentionTargetsNode = buildMentionTargetsNode(
        content,
        selfAgentId,
        isSoleAgent,
        userContext?.agentNames,
      )
      const authorTaskAttr = formatAuthorTaskAttr(event, userContext)
      const authorTaskAttrPart = authorTaskAttr ? ` ${authorTaskAttr}` : ''
      const body = `<content>${cdata(content)}</content>${formatInlineAgentChanges(event.agentChanges, selfAgentId, userContext?.agentNames)}`
      const tag =
        event.authorType === 'user'
          ? 'user-comment'
          : event.authorType === 'system'
            ? 'system-notification'
            : 'agent-comment'
      return `<${tag} id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${body}</${tag}>${mentionTargetsNode}`
    }

    case 'auto_follow_up':
    case 'pull_request_merged': {
      const content = event.content || ''
      const mentionTargetsNode = buildMentionTargetsNode(
        content,
        selfAgentId,
        isSoleAgent,
        userContext?.agentNames,
      )
      const authorTaskAttr = formatAuthorTaskAttr(event, userContext)
      // attr 由调用方显式拼空格，formatAuthorTaskAttr 返回纯属性不带前导空格
      const authorTaskAttrPart = authorTaskAttr ? ` ${authorTaskAttr}` : ''
      if (event.authorType === 'user') {
        return `<user-comment id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</user-comment>${mentionTargetsNode}`
      }
      if (event.authorType === 'system') {
        return `<system-notification id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</system-notification>${mentionTargetsNode}`
      }
      // history 回放的自己评论作为上下文保留（正常渲染为 agent-comment）
      return `<agent-comment id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</agent-comment>${mentionTargetsNode}`
    }

    case 'tasks_linked':
      return `<tasks-linked id="${id}" author="${author}" related="${escapeAttr(formatTaskReference(event.relatedTaskId, userContext?.taskTitles))}" time="${escapeAttr(time)}" />`

    case 'workflow_action': {
      const authorTaskAttr = formatAuthorTaskAttr(event, userContext)
      // 旧模型事件读取时动作置空：有正文按汇报卡展示，无正文折叠。
      if (!event.workflowAction) {
        if (!event.content) return ''
        const tag =
          event.authorType === 'user'
            ? 'user-comment'
            : event.authorType === 'system'
              ? 'system-notification'
              : 'agent-comment'
        const attrPart = authorTaskAttr ? ` ${authorTaskAttr}` : ''
        return `<${tag} id="${id}" author="${author}" time="${escapeAttr(time)}"${attrPart}><content>${cdata(event.content)}</content></${tag}>${buildMentionTargetsNode(event.content, selfAgentId, isSoleAgent, userContext?.agentNames)}`
      }
      const attrs = [
        `id="${id}"`,
        `author="${author}"`,
        ...(event.workflowAction ? [`action="${escapeAttr(event.workflowAction)}"`] : []),
        ...(event.workflowAction
          ? [`label="${escapeAttr(workflowActionLabel(event.workflowAction, event.oldStage))}"`]
          : []),
        ...(event.oldStage ? [`old="${escapeAttr(event.oldStage)}"`] : []),
        ...(event.newStage ? [`new="${escapeAttr(event.newStage)}"`] : []),
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      const body = `<content>${cdata(event.content)}</content>${formatInlineAgentChanges(event.agentChanges, selfAgentId, userContext?.agentNames)}`
      const formatted =
        event.content || event.agentChanges?.length
          ? `<workflow-action ${attrs.join(' ')}>${body}</workflow-action>${buildMentionTargetsNode(event.content, selfAgentId, isSoleAgent, userContext?.agentNames)}`
          : `<workflow-action ${attrs.join(' ')} />`
      if (event.newStage !== 'done') return formatted
      return `${formatted}\n<memory-maintenance>${cdata(memoryMaintenancePrompt)}</memory-maintenance>`
    }

    case 'child_event': {
      const attrs = [
        `id="${id}"`,
        `author="${author}"`,
        `related="${escapeAttr(formatTaskReference(event.relatedTaskId, userContext?.taskTitles))}"`,
        ...(event.workflowAction ? [`action="${escapeAttr(event.workflowAction)}"`] : []),
        ...(event.oldStage ? [`old="${escapeAttr(event.oldStage)}"`] : []),
        ...(event.newStage ? [`new="${escapeAttr(event.newStage)}"`] : []),
        `time="${escapeAttr(time)}"`,
      ]
      // content 里只有 task 引用、无 agent @，不拼 mention-targets，避免被渲染成「未 @ 任何人」
      return `<child-event ${attrs.join(' ')}>${cdata(event.content)}</child-event>`
    }

    case 'reaction': {
      // 轻回复不产 mention-targets：它是挂在被回复事件上的轻量标记，不构成回复义务。
      const body = event.content || (event.workflowAction === 'accept' ? '✅' : '')
      const actionAttr = event.workflowAction ? ` action="${escapeAttr(event.workflowAction)}"` : ''
      return `<reaction id="${id}" author="${author}" event-id="${escapeAttr(String(event.reactionToEventId))}"${actionAttr} time="${escapeAttr(time)}">${cdata(body)}</reaction>`
    }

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
      const rendered = formatTaskEvent(event, selfAgentId, isSoleAgent, deliveryContext)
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
