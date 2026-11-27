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
import { lexer, walkTokens } from 'marked'
import type { TaskEvent } from '../schemas/task-events'
import { extractMentionedAgentIds, extractMentionedUserIds } from '../utils/markdown-mentions'
import { type EventDeliveryContext, formatMentionedDeliveryContext } from './event-delivery-context'
import type { OpeningHistoryOmission } from './opening-history-selector'
import { requiresCommentReply } from './reply-reminder'
import type { AppliedTaskAgentChange } from './task-agent-changes'

/**
 * 记忆维护指令（`memory-maintenance.md`）。
 *
 * Bun 构建时以 text 导入嵌入二进制，所以改这几个 md 要重新构建发布、并在部署上装新包，
 * 才会在 done 指令里生效；直接在源码里改完就跑任务，注入的仍是旧文本。
 * 非 Bun 运行时（node / 测试）读的是 import.meta.url 旁边的文件。
 */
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
  ctx?: Pick<
    EventDeliveryContext,
    'agentNames' | 'userNames' | 'programTokenNames' | 'ownerUserId' | 'creatorUserId'
  >,
): string {
  if (event.authorType === 'programToken') {
    // 纯文本"令牌名（程序）"：不新增 mention://programToken 协议。
    const name = event.authorId === null ? null : ctx?.programTokenNames?.get(event.authorId)
    return escapeAttr(`${name ?? '未知程序'}（程序）`)
  }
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
 * 流程阶段属性：阶段未变时只写当前阶段，发生迁移时写成 `旧 → 新`。
 *
 * 替代原来的 old / new 两个属性：Agent 一眼能看出这一步有没有换阶段。
 */
function formatWorkflowStageAttr(oldStage?: string | null, newStage?: string | null): string[] {
  if (!oldStage && !newStage) return []
  if (!oldStage || !newStage || oldStage === newStage)
    return [`stage="${escapeAttr(oldStage ?? newStage ?? '')}"`]
  return [`stage="${escapeAttr(`${oldStage} → ${newStage}`)}"`]
}

/**
 * CDATA 包裹：内部内容不需 escape。
 * 内容含 ]]> 时拆成两段 CDATA（XML 标准做法），避免提前结束。
 */
export function cdata(s: string): string {
  return `<![CDATA[${s.replace(/]]>/g, ']]]]><![CDATA[>')}]]>`
}

/** 正文为空时不产 `<content>` 节点：空节点没有信息，只会占提示词空间。 */
function formatContentNode(content: string): string {
  return content ? `<content>${cdata(content)}</content>` : ''
}

const BRIEFING_HINT =
  '这是一条呈报，由审查者审查，结果用 accept/reject 流程动作回复，不要另发评论。'

/** 和 Server 判断呈报的口径一致：没有 workflowAction，或 proposal/acceptance。 */
function isBriefingComment(event: TaskEvent): boolean {
  if (event.type !== 'comment' || event.authorType !== 'agent') return false
  if (
    event.workflowAction !== undefined &&
    event.workflowAction !== 'proposal' &&
    event.workflowAction !== 'acceptance'
  ) {
    return false
  }
  return extractMentionedUserIds(event.content ?? '').length > 0
}

/**
 * 构建 mention-targets 节点：列出这条评论/流程动作明确 @ 的 agent。
 *
 * CDATA 原文不动，@ 关系作为独立 sibling 节点给出（派生信息走 sibling 节点，元数据走属性）。
 * 沿用 formatAgentIds 的 `(你)` 后缀
 * 标记当前 agent——agent 扫一眼列表就知道"@ 的是不是我"。
 *
 * 显式 @ 优先；没有显式 @ 时：
 *  - 空正文：不产节点（纯成员指令没有可回应的内容）
 *  - 单 Agent 任务 + 预期回复 + 作者不是自己：隐式 `(你)`，与 reply-reminder STRONG 一致
 *  - 其余：`未 @ 任何人`，按分工/上下文/SOFT 提醒判断
 *
 * 作者是自己时不隐式 @ 自己：reply-reminder 对本人事件清零，两边信号必须一致。
 *
 * 呈报（briefing）时，mention-targets 的内容换成审查提示，不再写「未 @ 任何人」。
 */
function buildMentionTargetsNode(
  content: string,
  selfAgentId: number,
  isSoleAgent = false,
  agentNames?: ReadonlyMap<number, string>,
  implicitSelf = true,
  briefing = false,
): string {
  const ids = extractMentionedAgentIds(content)
  const hint = briefing ? BRIEFING_HINT : ''
  if (ids.length === 0) {
    if (hint) return `\n<mention-targets>${hint}</mention-targets>`
    if (content.trim().length === 0) return ''
    if (isSoleAgent && implicitSelf) {
      return `\n<mention-targets>${escapeAttr(formatIdentity('agent', selfAgentId, selfAgentId, agentNames, true))}</mention-targets>`
    }
    return '\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>'
  }
  const agents = formatAgentIds(ids, selfAgentId, agentNames, true)
  return `\n<mention-targets>${agents}${hint ? `；${hint}` : ''}</mention-targets>`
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/**
 * 入站兜底事件可能带着与已知类型不匹配的字段值（如 content 是数字/对象）。
 * 渲染前统一归一，避免任何一条坏事件在 cdata/escape 处抛错、拖垮整批投递。
 * 只校正 formatter 会读取的字段；其余字段原样保留。
 */
function normalizeTaskEvent(raw: TaskEvent): TaskEvent {
  const event = { ...(raw as unknown as Record<string, unknown>) }
  if ('content' in event) event.content = typeof event.content === 'string' ? event.content : ''
  for (const key of ['workflowAction', 'oldStage', 'newStage']) {
    if (key in event && typeof event[key] !== 'string') delete event[key]
  }
  for (const key of ['relatedTaskId', 'reactionToEventId']) {
    if (key in event && !Number.isSafeInteger(event[key])) delete event[key]
  }
  if ('agentChanges' in event) {
    event.agentChanges = Array.isArray(event.agentChanges)
      ? event.agentChanges.filter(isRecord)
      : undefined
  }
  if ('changes' in event) {
    event.changes = Array.isArray(event.changes) ? event.changes.filter(isRecord) : []
  }
  return event as unknown as TaskEvent
}

/** workfile Markdown 链接：标签任意，ref 必须是标准形态。 */
const WORKFILE_MARKDOWN_LINK =
  /\[[^\]]*\]\((mention:\/\/workfile\/[1-9]\d*\/[1-9]\d*\.[a-z0-9]{1,10})\)/g

/** 正则转义：按行前缀容错定位容器内代码块时用。 */
function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')
}

/**
 * Markdown 代码块/行内代码在原文里的字符区间。
 *
 * 以 marked token 为准（围栏块、缩进块、行内代码都由它判定），不手写语法分支。
 * 容器里的代码块，token.raw 会去掉列表/引用前缀（"> "、缩进），精确匹配失败时按行
 * 前缀容错再找一次；区间长度用实际匹配长度，避免漏掉前缀部分。
 */
function codeRanges(content: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = []
  let cursor = 0
  walkTokens(lexer(content), (token) => {
    if (token.type !== 'code' && token.type !== 'codespan') return
    const raw = token.raw
    if (!raw) return
    let start = content.indexOf(raw, cursor)
    let end = start < 0 ? -1 : start + raw.length
    if (start < 0) {
      const pattern = raw
        .split('\n')
        .map((line) => '[ \\t>]*' + escapeRegExp(line))
        .join('\n')
      const match = new RegExp(pattern).exec(content.slice(cursor))
      if (!match) return
      start = cursor + match.index
      end = start + match[0].length
    }
    const previous = ranges[ranges.length - 1]
    if (previous && start < previous[1]) return
    ranges.push([start, end])
    cursor = end
  })
  return ranges
}

/**
 * 在真正的 Markdown 链接后补本机路径：只补 Server 下发的、本任务本机的 workfile；
 * 代码块（围栏/缩进）与行内代码里的 ref 原样保留（那是示例，不是引用）。
 */
export function formatWorkfilePaths(
  content: string,
  workfiles: ReadonlyMap<string, string> | undefined,
): string {
  if (!workfiles || workfiles.size === 0) return content
  const replaceLinks = (segment: string) =>
    segment.replace(WORKFILE_MARKDOWN_LINK, (whole, ref: string) => {
      const path = workfiles.get(ref)
      return path ? `${whole}（本机路径：${path}）` : whole
    })
  const ranges = codeRanges(content)
  let result = ''
  let position = 0
  for (const [start, end] of ranges) {
    result += replaceLinks(content.slice(position, start)) + content.slice(start, end)
    position = end
  }
  return result + replaceLinks(content.slice(position))
}

/**
 * 格式化单个 TaskEvent 为 XML 提示词文本。
 *
 * @param rawEvent 业务事件
 * @param selfAgentId 当前 session 的 agentId；author 属性与 agent id 数组中
 *                    等于此值时追加 "(你)" 后缀以强化自身识别
 * @param userContext 投递上下文；提供 agent/user 名称、任务标题与当前负责人/创建者 id
 */
export function formatTaskEvent(
  rawEvent: TaskEvent,
  selfAgentId: number,
  isSoleAgent = false,
  userContext?: Pick<
    EventDeliveryContext,
    | 'agentNames'
    | 'userNames'
    | 'programTokenNames'
    | 'taskTitles'
    | 'workfiles'
    | 'ownerUserId'
    | 'creatorUserId'
  >,
): string {
  const normalized = normalizeTaskEvent(rawEvent)
  const event: TaskEvent =
    userContext?.workfiles?.size &&
    'content' in normalized &&
    typeof normalized.content === 'string'
      ? ({
          ...normalized,
          content: formatWorkfilePaths(normalized.content, userContext.workfiles),
        } as TaskEvent)
      : normalized
  const time = formatTime(event.createdAt)
  // system 没有可标识的身份：标签/事件类型已经表达来源，author="system" 只是噪音。
  const authorValue =
    event.authorType === 'system' ? '' : `author="${formatAuthor(event, selfAgentId, userContext)}"`
  const authorPart = authorValue ? ` ${authorValue}` : ''
  const id = escapeAttr(String(event.id))
  const authorTaskAttr = formatAuthorTaskAttr(event, userContext)
  const authorTaskAttrPart = authorTaskAttr ? ` ${authorTaskAttr}` : ''
  // 只有预期要回复的事件才在单 Agent 任务里隐式 @ 自己；作者是自己时不 @ 自己（reply-reminder 同样跳过）。
  const implicitSelf =
    !(event.authorType === 'agent' && event.authorId === selfAgentId) && requiresCommentReply(event)
  // 不预期回复的事件（如合并通知）不产 mention-targets，避免出现「未 @ 任何人」这种无意义节点。
  const mentionTargets = (content: string) =>
    requiresCommentReply(event)
      ? buildMentionTargetsNode(
          content,
          selfAgentId,
          isSoleAgent,
          userContext?.agentNames,
          implicitSelf,
          isBriefingComment(event),
        )
      : ''

  switch (event.type) {
    case 'task_created': {
      const body = formatContentNode(event.content ?? '')
      const open = `<task-created id="${id}"${authorPart} time="${escapeAttr(time)}"${authorTaskAttrPart}`
      return body ? `${open}>${body}</task-created>` : `${open} />`
    }

    case 'agents_updated': {
      const attrs: string[] = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        ...formatAgentChangeAttrs(event.changes, selfAgentId, userContext?.agentNames),
      ]
      attrs.push(`time="${escapeAttr(time)}"`)
      if (authorTaskAttr) attrs.push(authorTaskAttr)
      return `<agents-updated ${attrs.join(' ')} />`
    }

    case 'task_closed':
      return `<task-closed id="${id}"${authorPart} time="${escapeAttr(time)}"${authorTaskAttrPart} />`

    case 'task_reopened':
      return `<task-reopened id="${id}"${authorPart} time="${escapeAttr(time)}"${authorTaskAttrPart} />`

    case 'comment': {
      const content = event.content || ''
      const tag =
        event.authorType === 'user'
          ? 'user-comment'
          : event.authorType === 'system'
            ? 'system-notification'
            : 'agent-comment'
      const attrs = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        ...(event.reactionToEventId === undefined
          ? []
          : [`event-id="${escapeAttr(String(event.reactionToEventId))}"`]),
        ...(event.workflowAction
          ? [
              `action="${escapeAttr(event.workflowAction)}"`,
              ...formatWorkflowStageAttr(event.oldStage, event.newStage),
            ]
          : []),
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      const body = `${formatContentNode(content)}${formatInlineAgentChanges(event.agentChanges, selfAgentId, userContext?.agentNames)}`
      const open = `<${tag} ${attrs.join(' ')}`
      return `${body ? `${open}>${body}</${tag}>` : `${open} />`}${mentionTargets(content)}`
    }

    // 自动跟进与合并通知都是系统给 Agent 的通知：正文已说明是什么事，
    // 单独拆标签没有额外信息，反而与历史上同类 system comment 的渲染不一致。
    case 'auto_follow_up':
    case 'pull_request_merged': {
      const content = event.content || ''
      const tag =
        event.authorType === 'user'
          ? 'user-comment'
          : event.authorType === 'system'
            ? 'system-notification'
            : 'agent-comment'
      const attrs = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      // 正文格式沿用原系统通知的裸 CDATA，不额外引入 <content> 包装。
      const body = content ? cdata(content) : ''
      const open = `<${tag} ${attrs.join(' ')}`
      return `${body ? `${open}>${body}</${tag}>` : `${open} />`}${mentionTargets(content)}`
    }

    case 'tasks_linked':
      // related 已经是被关联任务；作者来源不再重复给 from-task（真实数据 28 条里 26 条二者相同）。
      return `<tasks-linked id="${id}"${authorPart} related="${escapeAttr(formatTaskReference(event.relatedTaskId, userContext?.taskTitles))}" time="${escapeAttr(time)}" />`

    case 'workflow_action': {
      // 旧模型事件读取时动作置空：有正文按汇报卡展示，无正文折叠。
      if (!event.workflowAction) {
        if (!event.content) return ''
        const tag =
          event.authorType === 'user'
            ? 'user-comment'
            : event.authorType === 'system'
              ? 'system-notification'
              : 'agent-comment'
        const attrs = [
          `id="${id}"`,
          ...(authorValue ? [authorValue] : []),
          `time="${escapeAttr(time)}"`,
          ...(authorTaskAttr ? [authorTaskAttr] : []),
        ]
        return `<${tag} ${attrs.join(' ')}>${formatContentNode(event.content)}</${tag}>${mentionTargets(event.content)}`
      }
      const attrs = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        `action="${escapeAttr(event.workflowAction)}"`,
        ...formatWorkflowStageAttr(event.oldStage, event.newStage),
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      const body = `${formatContentNode(event.content)}${formatInlineAgentChanges(event.agentChanges, selfAgentId, userContext?.agentNames)}`
      const open = `<workflow-action ${attrs.join(' ')}`
      const formatted = body
        ? `${open}>${body}</workflow-action>${mentionTargets(event.content)}`
        : `${open} />`
      if (event.newStage !== 'done') return formatted
      return `${formatted}\n<memory-maintenance>${cdata(memoryMaintenancePrompt)}</memory-maintenance>`
    }

    case 'child_event': {
      const attrs = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        `related="${escapeAttr(formatTaskReference(event.relatedTaskId, userContext?.taskTitles))}"`,
        ...(event.workflowAction ? [`action="${escapeAttr(event.workflowAction)}"`] : []),
        ...formatWorkflowStageAttr(event.oldStage, event.newStage),
        `time="${escapeAttr(time)}"`,
      ]
      const body = event.content ? cdata(event.content) : ''
      const open = `<child-event ${attrs.join(' ')}`
      // content 里只有 task 引用、无 agent @，不拼 mention-targets，避免被渲染成「未 @ 任何人」
      return body ? `${open}>${body}</child-event>` : `${open} />`
    }

    case 'reaction': {
      // 轻回复不产 mention-targets：它是挂在被回复事件上的轻量标记，不构成回复义务。
      const body = event.content || (event.workflowAction === 'accept' ? '✅' : '')
      const attrs = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        `event-id="${escapeAttr(String(event.reactionToEventId))}"`,
        ...(event.workflowAction
          ? [
              `action="${escapeAttr(event.workflowAction)}"`,
              ...formatWorkflowStageAttr(event.oldStage, event.newStage),
            ]
          : []),
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      const open = `<reaction ${attrs.join(' ')}`
      return body ? `${open}>${cdata(body)}</reaction>` : `${open} />`
    }

    case 'task_triggered': {
      const attrs: string[] = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        ...formatAgentChangeAttrs(event.agentChanges ?? [], selfAgentId, userContext?.agentNames),
      ]
      attrs.push(`time="${escapeAttr(time)}"`)
      if (authorTaskAttr) attrs.push(authorTaskAttr)
      const open = `<task-triggered ${attrs.join(' ')}`
      const body = event.content ? formatContentNode(event.content) : ''
      return body ? `${open}>${body}</task-triggered>` : `${open} />`
    }

    default: {
      // 宽进：Server 先升级、daemon 还不认识的新类型不能让整页/整个 session 失败。
      // 严出：已知类型走各自的严格格式；无法识别的类型给通用标签，正文照常可见。
      const unknownEvent = event as { type: string; content?: unknown }
      const content = typeof unknownEvent.content === 'string' ? unknownEvent.content : ''
      const attrs = [
        `id="${id}"`,
        ...(authorValue ? [authorValue] : []),
        `type="${escapeAttr(unknownEvent.type)}"`,
        `time="${escapeAttr(time)}"`,
      ]
      const body = formatContentNode(content)
      const open = `<unknown-event ${attrs.join(' ')}`
      return body ? `${open}>${body}</unknown-event>` : `${open} />`
    }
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
      // 兜底事件的 content 形态不可预知：只有字符串才参与引用解析。
      const rawContent = 'content' in event ? event.content : ''
      const content = typeof rawContent === 'string' ? rawContent : ''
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
