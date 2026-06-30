/**
 * TaskEvent 格式化模块
 *
 * 把 TaskEvent（业务事件）转换成 Agent 能理解的提示词文本。
 *
 * 两种合并级别：
 *  - buildFirstPrompt：session 的第一批事件，前面拼上任务完整上下文（Markdown 头部）+ 中途加入提示
 *  - formatBatch：后续批次，只拼接事件内容
 *  - formatTaskEvent：单事件格式化（上面两个共用），用 XML 标签包裹
 *
 * XML 写法（写法 C：属性 + CDATA）：
 *  - 短字段（time/title/repo/author 等）放属性，属性值用 escapeXml
 *  - 长 content（评论内容）用 CDATA 包裹，不需 escape
 *  - LLM 对 CDATA 内容识别能力强，避免属性值转义后中文夹 &lt; 难读
 *
 * 中途加入判断：
 *  - 自己是这个任务的第一个 Agent（自己加入前没有别的 Agent 被分配过）→ 首次分配
 *  - 否则 → 中途加入
 */

import { join } from 'node:path'
import type { TaskRow } from '../db/tasks'
import { getBeecodeaiDir } from '../env-config'
import type { TaskEvent } from '../schemas/task-events'
import { extractAttachmentRelpaths } from '../utils/markdown-attachments'

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString('zh-CN')
}

/** XML 属性值 escape：转义 5 个特殊字符 */
function escapeAttr(s: string): string {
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
 * CDATA 包裹：内部内容不需 escape。
 * 内容含 ]]> 时拆成两段 CDATA（XML 标准做法），避免提前结束。
 */
function cdata(s: string): string {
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
function buildAttachmentPathsNode(content: string): string {
  const relpaths = extractAttachmentRelpaths(content)
  if (relpaths.length === 0) return ''
  const beecodeaiDir = getBeecodeaiDir()
  const lines = relpaths.map((rp) => {
    const absolutePath = join(beecodeaiDir, 'uploads', rp)
    return `attachment://${rp} → ${absolutePath}`
  })
  return `\n<attachment-paths>\n${lines.join('\n')}\n</attachment-paths>`
}

/**
 * 格式化单个 TaskEvent 为 XML 提示词文本。
 *
 * @param event 业务事件
 * @param selfAgentId 当前 session 的 agentId（用于在 agents_updated 里把"自己"标为"你"）
 */
export function formatTaskEvent(event: TaskEvent, selfAgentId: string): string {
  const time = formatTime(event.created_at)
  const author = escapeAttr(event.author_id ?? '')

  switch (event.type) {
    case 'task_created': {
      const attrs = [
        `author="${author}"`,
        `title="${escapeAttr(event.new_title)}"`,
        `repo="${escapeAttr(event.repo_id)}"`,
        `time="${escapeAttr(time)}"`,
      ]
      if (event.content) {
        return `<task-created ${attrs.join(' ')}>${cdata(event.content)}</task-created>${buildAttachmentPathsNode(event.content)}`
      }
      return `<task-created ${attrs.join(' ')} />`
    }

    case 'title_changed':
      return `<title-changed author="${author}" old="${escapeAttr(event.old_title)}" new="${escapeAttr(event.new_title)}" time="${escapeAttr(time)}" />`

    case 'agents_updated': {
      const addIds = (event.add || []).map((id) => (id === selfAgentId ? '你' : id))
      const removeIds = (event.remove || []).map((id) => (id === selfAgentId ? '你' : id))
      const attrs: string[] = [`author="${author}"`]
      if (addIds.length > 0) attrs.push(`added="${escapeAttr(addIds.join(', '))}"`)
      if (removeIds.length > 0) attrs.push(`removed="${escapeAttr(removeIds.join(', '))}"`)
      attrs.push(`time="${escapeAttr(time)}"`)
      return `<agents-updated ${attrs.join(' ')} />`
    }

    case 'task_closed':
      return `<task-closed author="${author}" time="${escapeAttr(time)}" />`

    case 'task_reopened':
      return `<task-reopened author="${author}" time="${escapeAttr(time)}" />`

    case 'comment': {
      const content = event.content || ''
      const pathsNode = buildAttachmentPathsNode(content)
      if (event.author_type === 'human') {
        return `<boss-comment author="${author}" time="${escapeAttr(time)}">${cdata(content)}</boss-comment>${pathsNode}`
      }
      if (event.author_type === 'system') {
        return `<system-notification author="${author}" time="${escapeAttr(time)}">${cdata(content)}</system-notification>${pathsNode}`
      }
      // author_type === 'agent'（非自己的；自己的已被 consumeEvents 过滤）
      return `<agent-comment author="${author}" time="${escapeAttr(time)}">${cdata(content)}</agent-comment>${pathsNode}`
    }

    case 'tasks_linked':
      return `<tasks-linked author="${author}" related="${escapeAttr(event.related_task_id)}" time="${escapeAttr(time)}" />`

    case 'stage_changed': {
      // null 表示未设置阶段，格式化时显示为"(无)"
      const oldStage = event.old_stage ?? '(无)'
      const newStage = event.new_stage ?? '(无)'
      const attrs = [
        `author="${author}"`,
        `old="${escapeAttr(oldStage)}"`,
        `new="${escapeAttr(newStage)}"`,
        `time="${escapeAttr(time)}"`,
      ]
      if (event.add_agents && event.add_agents.length > 0) {
        const addIds = event.add_agents.map((id) => (id === selfAgentId ? '你' : id))
        attrs.push(`added="${escapeAttr(addIds.join(', '))}"`)
      }
      if (event.content) {
        return `<stage-changed ${attrs.join(' ')}>${cdata(event.content)}</stage-changed>${buildAttachmentPathsNode(event.content)}`
      }
      return `<stage-changed ${attrs.join(' ')} />`
    }

    case 'agents_paused': {
      // add → 暂停的 agent（从 active 移到 paused）
      // remove → 恢复的 agent（从 paused 移回 active）
      const pausedIds = (event.add || []).map((id) => (id === selfAgentId ? '你' : id))
      const resumedIds = (event.remove || []).map((id) => (id === selfAgentId ? '你' : id))
      const attrs: string[] = [`author="${author}"`]
      if (pausedIds.length > 0) attrs.push(`paused="${escapeAttr(pausedIds.join(', '))}"`)
      if (resumedIds.length > 0) attrs.push(`resumed="${escapeAttr(resumedIds.join(', '))}"`)
      attrs.push(`time="${escapeAttr(time)}"`)
      return `<agents-paused ${attrs.join(' ')} />`
    }

    case 'task_triggered':
      return `<task-triggered author="${author}" time="${escapeAttr(time)}" />`

    default:
      return `<unknown-event author="${author}" type="${escapeAttr((event as { type: string }).type)}" time="${escapeAttr(time)}" />`
  }
}

/** 合并一批事件为一个字符串（事件之间用空行分隔） */
export function formatBatch(events: TaskEvent[], selfAgentId: string): string {
  return events.map((e) => formatTaskEvent(e, selfAgentId)).join('\n\n')
}

export interface FirstPromptContext {
  agent: { id: string }
  task: Pick<TaskRow, 'id' | 'title'>
}

/**
 * 从事件中提取本次加入的 agent ID 列表。
 *
 * agents_updated 和 stage_changed.add_agents 都可以加入 agent，
 * 统一提取逻辑供 isAssignedAtStart 使用。
 */
function getAddedAgentIds(e: TaskEvent): string[] {
  if (e.type === 'agents_updated') return e.add ?? []
  if (e.type === 'stage_changed') return e.add_agents ?? []
  return []
}

/**
 * 判断当前 Agent 是否是这个任务的"首个 Agent"。
 *
 * 规则：找到自己**最后一次**加入的事件（agents_updated 或 stage_changed.add_agents），
 * 如果在它之前没有别的 Agent 被加入过（不算自己，不论是不是同批次）→ 首次分配；
 * 否则 → 中途加入。
 *
 * 支持 agents_updated 和 stage_changed.add_agents 两种加入方式。
 *
 * 边界：
 *  - 自己从未被分配过 → 视为中途加入（防御性默认）
 *  - 自己加入、退出、再加入 → 看最后一次加入前的状态
 */
function isAssignedAtStart(events: TaskEvent[], selfAgentId: string): boolean {
  // 找到自己最后一次加入的事件位置（事件按时间升序）
  // 通过 getAddedAgentIds 统一处理 agents_updated 和 stage_changed
  let lastSelfJoinIdx = -1
  for (let i = 0; i < events.length; i++) {
    const added = getAddedAgentIds(events[i])
    if (added.includes(selfAgentId)) {
      lastSelfJoinIdx = i
    }
  }
  if (lastSelfJoinIdx === -1) return false

  // 检查最后一次加入之前，是否有任何其他 Agent 被加入过
  for (let i = 0; i < lastSelfJoinIdx; i++) {
    const otherAdded = getAddedAgentIds(events[i]).filter((id) => id !== selfAgentId)
    if (otherAdded.length > 0) return false
  }
  return true
}

/**
 * 构建 session 的第一批事件提示词。
 *
 * 头部（## 当前任务 / ## 说明）保留 Markdown 风格，便于人类阅读。
 * 事件流部分用 XML（写法 C：属性 + CDATA），便于 LLM 识别边界。
 *
 * 注意：Agent 身份、Repo 信息、工具指南等已在系统提示词中，此处不重复。
 */
export function buildFirstPrompt(
  events: TaskEvent[],
  selfAgentId: string,
  ctx: FirstPromptContext,
): string {
  const { task } = ctx

  const assigned = isAssignedAtStart(events, selfAgentId)
  const assignmentLine = assigned
    ? '你已被分配到此任务。以下是该任务的完整事件历史。'
    : '你是中途加入此任务的。以下是该任务的完整事件历史。'

  const header = `## 当前任务

- **任务 ID**: ${task.id}
- **标题**: ${task.title}

## 说明

${assignmentLine}`

  const eventsText = formatBatch(events, selfAgentId)
  return eventsText ? `${header}\n\n---\n\n${eventsText}` : header
}
