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

import type { TaskEvent } from '../schemas/task-events'
import { extractAttachmentRelpaths } from '../utils/markdown-attachments'
import { extractMentionedAgentIds } from '../utils/markdown-mentions'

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
 * - author_id 为 null 时：按 author_type 兜底为 "boss" 或 "system"
 * - author_id 非 null 时：保留真实 id；若等于 selfAgentId 则追加 "(你)" 后缀
 */
function formatAuthor(event: TaskEvent, selfAgentId: string): string {
  if (event.author_id) {
    const suffix = event.author_id === selfAgentId ? '(你)' : ''
    return escapeAttr(event.author_id + suffix)
  }
  return event.author_type === 'system' ? 'system' : 'boss'
}

/**
 * 格式化 agent id 数组为 XML 属性值（逗号分隔）。
 * 保留真实 id；若等于 selfAgentId 则追加 "(你)" 后缀。
 */
function formatAgentIds(ids: string[], selfAgentId: string): string {
  return escapeAttr(ids.map((id) => (id === selfAgentId ? `${id}(你)` : id)).join(', '))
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
 * 投递给 Agent 时，评论原文（CDATA）保持原始 `attachment://` 链接不动——markdown 语法不被
 * 破坏，且与 DB 存储一致，避免 Agent 把"resolve 后的格式"误当成引用格式模仿回写（历史教训：
 * 旧实现把 `(file: /abs/path)` 内联追加进原文，既破坏 `](url)` 链接，又制造认知错位）。
 *
 * 绝对路径以独立的 `<attachment-paths>` 节点给出，供 Agent 用 Read 工具读取附件。
 * 用 markdown AST 提取（extractAttachmentRelpaths），只识别真正的链接/图片，跳过代码块。
 * 不校验文件是否存在（由上游保证引用有效）。无 attachment:// 链接时返回空串。
 */
function buildAttachmentPathsNode(
  content: string,
  attachmentPaths?: Readonly<Record<string, string>>,
): string {
  const relpaths = extractAttachmentRelpaths(content)
  if (relpaths.length === 0) return ''
  const lines = relpaths.map((rp) => {
    const ref = `attachment://${rp}`
    const absolutePath = attachmentPaths?.[ref]
    if (!absolutePath) throw new Error(`Missing materialized attachment path for ${ref}`)
    return `${ref} → ${absolutePath}`
  })
  return `\n<attachment-paths>\n${lines.join('\n')}\n</attachment-paths>`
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
  selfAgentId: string,
  isSoleAgent = false,
): string {
  const ids = extractMentionedAgentIds(content)
  if (ids.length === 0) {
    if (isSoleAgent) {
      return `\n<mention-targets>${escapeAttr(selfAgentId)}(你)</mention-targets>`
    }
    return '\n<mention-targets>未 @ 任何人</mention-targets>'
  }
  return `\n<mention-targets>${formatAgentIds(ids, selfAgentId)}</mention-targets>`
}

/**
 * 跨任务评论标识。当 author_task_id 与事件所在 task_id 不同时，
 * 返回 `from-task="xxx"` 属性，让 Agent 知道该评论来自哪个任务。
 */
function formatAuthorTaskAttr(event: TaskEvent): string {
  if (event.author_task_id && event.author_task_id !== event.task_id) {
    return `from-task="${escapeAttr(event.author_task_id)}"`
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
  selfAgentId: string,
  isSoleAgent = false,
  attachmentPaths?: Readonly<Record<string, string>>,
): string {
  const time = formatTime(event.created_at)
  const author = formatAuthor(event, selfAgentId)
  const id = escapeAttr(String(event.id))

  switch (event.type) {
    case 'task_created': {
      return `<task-created id="${id}" author="${author}" title="${escapeAttr(event.title)}" repo="${escapeAttr(event.repo_id)}" time="${escapeAttr(time)}" />`
    }

    case 'agents_updated': {
      if ('changes' in event) {
        const attrs: string[] = [`id="${id}"`, `author="${author}"`]
        const added: string[] = []
        const paused: string[] = []
        const resumed: string[] = []
        const removed: string[] = []
        for (const change of event.changes) {
          if (change.action === 'assign_agent') {
            added.push(change.agent_id)
          } else if (change.action === 'pause_agent') {
            paused.push(change.agent_id)
          } else if (change.action === 'resume_agent') {
            resumed.push(change.agent_id)
          } else if (change.action === 'remove_agent') {
            removed.push(change.agent_id)
          } else {
            attrs.push(
              `${change.role}-from="${escapeAttr(change.from_agent_id ?? '')}"`,
              `${change.role}-to="${escapeAttr(change.to_agent_id ?? '')}"`,
            )
          }
        }
        if (added.length > 0) attrs.push(`added="${formatAgentIds(added, selfAgentId)}"`)
        if (paused.length > 0) attrs.push(`paused="${formatAgentIds(paused, selfAgentId)}"`)
        if (resumed.length > 0) attrs.push(`resumed="${formatAgentIds(resumed, selfAgentId)}"`)
        if (removed.length > 0) attrs.push(`removed="${formatAgentIds(removed, selfAgentId)}"`)
        attrs.push(`time="${escapeAttr(time)}"`)
        return `<agents-updated ${attrs.join(' ')} />`
      }
      const added = event.added || []
      const paused = event.paused || []
      const removed = event.removed || []
      const attrs: string[] = [`id="${id}"`, `author="${author}"`]
      if (added.length > 0) attrs.push(`added="${formatAgentIds(added, selfAgentId)}"`)
      if (paused.length > 0) attrs.push(`paused="${formatAgentIds(paused, selfAgentId)}"`)
      if (removed.length > 0) attrs.push(`removed="${formatAgentIds(removed, selfAgentId)}"`)
      attrs.push(`time="${escapeAttr(time)}"`)
      return `<agents-updated ${attrs.join(' ')} />`
    }

    case 'task_closed':
      return `<task-closed id="${id}" author="${author}" time="${escapeAttr(time)}" privileged="off" />`

    case 'task_reopened':
      return `<task-reopened id="${id}" author="${author}" time="${escapeAttr(time)}" privileged="off" />`

    case 'comment': {
      const content = event.content || ''
      const pathsNode = buildAttachmentPathsNode(content, attachmentPaths)
      const mentionTargetsNode = buildMentionTargetsNode(content, selfAgentId, isSoleAgent)
      const authorTaskAttr = formatAuthorTaskAttr(event)
      // attr 由调用方显式拼空格，formatAuthorTaskAttr 返回纯属性不带前导空格
      const authorTaskAttrPart = authorTaskAttr ? ` ${authorTaskAttr}` : ''
      if (event.author_type === 'human') {
        return `<boss-comment id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</boss-comment>${pathsNode}${mentionTargetsNode}`
      }
      if (event.author_type === 'system') {
        return `<system-notification id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</system-notification>${pathsNode}${mentionTargetsNode}`
      }
      // author_type === 'agent'：live 自己评论已被 shouldFilterSelfEcho 过滤，
      // history 回放的自己评论作为上下文保留（正常渲染为 agent-comment）
      return `<agent-comment id="${id}" author="${author}" time="${escapeAttr(time)}"${authorTaskAttrPart}>${cdata(content)}</agent-comment>${pathsNode}${mentionTargetsNode}`
    }

    case 'tasks_linked':
      return `<tasks-linked id="${id}" author="${author}" related="${escapeAttr(event.related_task_id)}" time="${escapeAttr(time)}" />`

    case 'stage_changed': {
      // null 表示未设置阶段，格式化时显示为"(无)"
      const oldStage = event.old_stage ?? '(无)'
      const newStage = event.new_stage ?? '(无)'
      const authorTaskAttr = formatAuthorTaskAttr(event)
      const attrs = [
        `id="${id}"`,
        `author="${author}"`,
        `old="${escapeAttr(oldStage)}"`,
        `new="${escapeAttr(newStage)}"`,
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      if (event.add_agents && event.add_agents.length > 0) {
        attrs.push(`added="${formatAgentIds(event.add_agents, selfAgentId)}"`)
      }
      if (event.content) {
        return `<stage-changed ${attrs.join(' ')}>${cdata(event.content)}</stage-changed>${buildAttachmentPathsNode(event.content, attachmentPaths)}${buildMentionTargetsNode(event.content, selfAgentId, isSoleAgent)}`
      }
      return `<stage-changed ${attrs.join(' ')} />`
    }

    case 'workflow_action': {
      const authorTaskAttr = formatAuthorTaskAttr(event)
      const attrs = [
        `id="${id}"`,
        `author="${author}"`,
        `action="${escapeAttr(event.workflow_action)}"`,
        `old="${escapeAttr(event.old_stage)}"`,
        `new="${escapeAttr(event.new_stage)}"`,
        `time="${escapeAttr(time)}"`,
        ...(authorTaskAttr ? [authorTaskAttr] : []),
      ]
      const formatted = event.content
        ? `<workflow-action ${attrs.join(' ')}>${cdata(event.content)}</workflow-action>${buildAttachmentPathsNode(event.content, attachmentPaths)}${buildMentionTargetsNode(event.content, selfAgentId, isSoleAgent)}`
        : `<workflow-action ${attrs.join(' ')} />`
      if (event.new_stage !== 'done') return formatted
      const maintenance = `任务已进入 done。现在进行一次 Memory 维护和任务复盘：
1. 运行 beecodeai memory list 查看当前及 overflow Memory。
2. 只对本任务实际影响过行动且有代码、测试、结果或 Human 反馈支持的已有 Memory 执行 reinforce。
3. 把值得影响未来行为的新认知 add；已证伪或表达不准的内容立即 edit；不再需要的 Agent-managed 内容 forget。不要复制任务事件、评论、Git 或测试原文。
4. 完成后在任务评论中简要说明维护结果；无变化也要在任务评论中说明。处理完即可停止。`
      return `${formatted}\n<memory-maintenance>${cdata(maintenance)}</memory-maintenance>`
    }

    case 'task_triggered':
      return `<task-triggered id="${id}" author="${author}" time="${escapeAttr(time)}" />`

    default:
      return `<unknown-event id="${id}" author="${author}" type="${escapeAttr((event as { type: string }).type)}" time="${escapeAttr(time)}" />`
  }
}

import { buildCredentialNodes, type CredentialContextMap } from './event-credential-context'
import {
  buildReferencedRepoNodes,
  type ReferencedRepoContextMap,
} from './event-referenced-repo-context'

/** 合并一批事件为一个字符串（事件之间用空行分隔） */
export function formatBatch(
  events: TaskEvent[],
  selfAgentId: string,
  dsContexts?: CredentialContextMap,
  repoContexts?: ReferencedRepoContextMap,
  isSoleAgent = false,
  attachmentPaths?: Readonly<Record<string, string>>,
): string {
  return events
    .map((e) => {
      const formatted = formatTaskEvent(e, selfAgentId, isSoleAgent, attachmentPaths)
      const dsNodes = buildCredentialNodes(e, dsContexts)
      const repoNodes = buildReferencedRepoNodes(e, repoContexts)
      const extra = [dsNodes, repoNodes].filter(Boolean).join('\n')
      return extra ? `${formatted}\n${extra}` : formatted
    })
    .join('\n\n')
}
