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

import { join } from 'node:path'
import type { TaskRow } from '../db/tasks'
import { getBeecodeaiDir } from '../env-config'
import type { TaskEvent } from '../schemas/task-events'
import { extractAttachmentRelpaths } from '../utils/markdown-attachments'
import { extractMentionedAgentIds, extractMentionedDataSourceIds } from '../utils/markdown-mentions'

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
 * 构建 mention-targets 节点：列出这条评论/阶段评论明确 @ 的 agent。
 *
 * CDATA 原文不动，@ 关系作为独立 sibling 节点给出（和 <attachment-paths> 同款：
 * 派生信息走 sibling 节点，元数据走属性）。沿用 formatAgentIds 的 `(你)` 后缀
 * 标记当前 agent——agent 扫一眼列表就知道"@ 的是不是我"。
 *
 * 三态：
 *  - @ 了当前 agent：列表含 `(你)` → 必须回复/行动
 *  - @ 了别人没 @ 当前：列表无 `(你)` → 不抢对方分工，涉及自己可澄清
 *  - 没 @ 任何 agent：`未 @ 任何人` → 按分工/上下文/SOFT 提醒判断
 *
 * 设计：只给事实（@ 了谁），不替 agent 做行为决策。不输出"未@你"这种主动标注
 * （避免弱模型读成"不用管"而偷懒）。判断规则在系统提示词，配合 reply-reminder
 * 的 SOFT 提醒兜底。
 */
function buildMentionTargetsNode(content: string, selfAgentId: string): string {
  const ids = extractMentionedAgentIds(content)
  if (ids.length === 0) {
    return '\n<mention-targets>未 @ 任何人</mention-targets>'
  }
  return `\n<mention-targets>${formatAgentIds(ids, selfAgentId)}</mention-targets>`
}

/**
 * 格式化单个 TaskEvent 为 XML 提示词文本。
 *
 * @param event 业务事件
 * @param selfAgentId 当前 session 的 agentId；author 属性与 agent id 数组中
 *                    等于此值时追加 "(你)" 后缀以强化自身识别
 */
export function formatTaskEvent(event: TaskEvent, selfAgentId: string): string {
  const time = formatTime(event.created_at)
  const author = formatAuthor(event, selfAgentId)

  switch (event.type) {
    case 'task_created': {
      const attrs = [
        `author="${author}"`,
        `title="${escapeAttr(event.title)}"`,
        `repo="${escapeAttr(event.repo_id)}"`,
        `time="${escapeAttr(time)}"`,
      ]
      if (event.content) {
        return `<task-created ${attrs.join(' ')}>${cdata(event.content)}</task-created>${buildAttachmentPathsNode(event.content)}`
      }
      return `<task-created ${attrs.join(' ')} />`
    }

    case 'agents_updated': {
      const added = event.added || []
      const paused = event.paused || []
      const removed = event.removed || []
      const attrs: string[] = [`author="${author}"`]
      if (added.length > 0) attrs.push(`added="${formatAgentIds(added, selfAgentId)}"`)
      if (paused.length > 0) attrs.push(`paused="${formatAgentIds(paused, selfAgentId)}"`)
      if (removed.length > 0) attrs.push(`removed="${formatAgentIds(removed, selfAgentId)}"`)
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
      const mentionTargetsNode = buildMentionTargetsNode(content, selfAgentId)
      if (event.author_type === 'human') {
        return `<boss-comment author="${author}" time="${escapeAttr(time)}">${cdata(content)}</boss-comment>${pathsNode}${mentionTargetsNode}`
      }
      if (event.author_type === 'system') {
        return `<system-notification author="${author}" time="${escapeAttr(time)}">${cdata(content)}</system-notification>${pathsNode}${mentionTargetsNode}`
      }
      // author_type === 'agent'：live 自己评论已被 shouldFilterSelfEcho 过滤，
      // history 回放的自己评论作为上下文保留（正常渲染为 agent-comment）
      return `<agent-comment author="${author}" time="${escapeAttr(time)}">${cdata(content)}</agent-comment>${pathsNode}${mentionTargetsNode}`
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
        attrs.push(`added="${formatAgentIds(event.add_agents, selfAgentId)}"`)
      }
      if (event.content) {
        return `<stage-changed ${attrs.join(' ')}>${cdata(event.content)}</stage-changed>${buildAttachmentPathsNode(event.content)}${buildMentionTargetsNode(event.content, selfAgentId)}`
      }
      return `<stage-changed ${attrs.join(' ')} />`
    }

    case 'task_triggered':
      return `<task-triggered author="${author}" time="${escapeAttr(time)}" />`

    default:
      return `<unknown-event author="${author}" type="${escapeAttr((event as { type: string }).type)}" time="${escapeAttr(time)}" />`
  }
}

/**
 * 预计算的数据源上下文，供 formatBatch/buildFirstPrompt 注入。
 * key = data source id, value = 预格式化的 XML 字符串。
 */
export type DataSourceContextMap = Record<string, string>

/** 合并一批事件为一个字符串（事件之间用空行分隔） */
export function formatBatch(
  events: TaskEvent[],
  selfAgentId: string,
  dsContexts?: DataSourceContextMap,
): string {
  return events
    .map((e) => {
      const formatted = formatTaskEvent(e, selfAgentId)
      const nodes = buildDataSourceNodes(e, dsContexts)
      return nodes ? `${formatted}\n${nodes}` : formatted
    })
    .join('\n\n')
}

/**
 * 从事件 content 中提取 data-source mention，返回对应 XML 节点字符串。
 * 一个事件可以引用多个数据源，返回多个节点的拼接。
 */
function buildDataSourceNodes(event: TaskEvent, dsContexts?: DataSourceContextMap): string | null {
  if (!dsContexts) return null
  const content = (event as { content?: string }).content
  if (!content) return null

  const dsIds = extractMentionedDataSourceIds(content)
  if (dsIds.length === 0) return null

  return dsIds
    .filter((id) => dsContexts[id])
    .map((id) => dsContexts[id])
    .join('\n')
}

export interface FirstPromptContext {
  task: Pick<TaskRow, 'id' | 'title'> &
    Partial<Pick<TaskRow, 'stage' | 'is_recurring' | 'recurrence_rule' | 'description'>>
  /** 是否为恢复 session（SDK resume 已恢复完整对话历史）。true 时 consumeEvents 跳过 buildFirstPrompt */
  isResume?: boolean
}

/** Stage slug → 中文标签映射（与 system-prompt.ts 的 5 个 stage 对齐） */
const STAGE_LABELS: Record<string, string> = {
  discussing: '讨论',
  developing: '实施',
  reviewing: '代码审查',
  prmerge: '等待合并',
  done: '完成',
}

/** 格式化为 "slug（标签）"；未知 slug 只返回原值 */
function formatStageLabel(stage: string): string {
  const label = STAGE_LABELS[stage]
  return label ? `${stage}（${label}）` : stage
}

interface StageHint {
  /** 重复/定时任务显示；普通任务为 null（不输出任务类型行） */
  taskType: string | null
  currentStageText: string
  /** discussing/developing 的阶段规则引用行；reviewing/prmerge/done 为 null（无对应"工作阶段"细则） */
  stageRuleText: string | null
}

/**
 * 解析任务阶段提示。
 *
 * 有效 stage = task.stage（显式最权威）?? 按任务类型默认（重复/定时 → developing，普通 → discussing）。
 * 始终返回有效结果：缺字段（Partial）也退化为"普通任务 + discussing"，避免调用方忘传字段时
 * 静默回到"无阶段信息"状态（那会重新引入 agent 不知该讨论还是实施的问题）。
 *
 * 阶段规则引用系统提示词的"工作阶段"章节，不在首批 prompt 重复行为细则——
 * 系统提示词是规则唯一来源，避免两处文案漂移造成歧义。
 */
function resolveStageHint(task: FirstPromptContext['task']): StageHint {
  const isRecurring = task.is_recurring === true
  const currentStage = task.stage ?? (isRecurring ? 'developing' : 'discussing')

  // 普通任务是默认情况，不输出任务类型行；重复/定时任务需强调类型（解释为什么默认实施）
  const taskType = !isRecurring
    ? null
    : task.recurrence_rule
      ? '重复任务（定时触发）'
      : '重复任务（手动触发）'

  const stageRuleText =
    currentStage === 'discussing'
      ? '按系统提示词的讨论阶段规则执行。'
      : currentStage === 'developing'
        ? '按系统提示词的实施阶段规则执行。'
        : null

  return {
    taskType,
    currentStageText: formatStageLabel(currentStage),
    stageRuleText,
  }
}

/**
 * 构建 session 的第一批事件提示词。
 *
 * 头部（## 当前任务）保留 Markdown 风格，便于人类阅读。
 * 事件流部分用 XML（写法 C：属性 + CDATA），便于 LLM 识别边界。
 *
 * Agent 身份、Repo 信息、工具指南等已在系统提示词中，此处不重复。
 * Agent 的角色（首次分配 / 中途加入）可从事件流中自行推断。
 *
 * 注意：恢复 session（isResume=true）时不调用此函数，
 * consumeEvents 直接走 formatBatch，避免重复输出 header。
 */
export function buildFirstPrompt(
  events: TaskEvent[],
  selfAgentId: string,
  ctx: FirstPromptContext,
  dsContexts?: DataSourceContextMap,
): string {
  const { task } = ctx
  const stageHint = resolveStageHint(task)

  const lines = ['## 当前任务', '', `- **任务 ID**: ${task.id}`, `- **标题**: ${task.title}`]
  if (task.description) {
    lines.push(`- **描述**: ${task.description}`)
  }
  if (stageHint.taskType) {
    lines.push(`- **任务类型**: ${stageHint.taskType}`)
  }
  lines.push(`- **当前阶段**: ${stageHint.currentStageText}`)
  if (stageHint.stageRuleText) {
    lines.push(`- **阶段规则**: ${stageHint.stageRuleText}`)
  }
  const header = lines.join('\n')

  const eventsText = formatBatch(events, selfAgentId, dsContexts)
  return eventsText ? `${header}\n\n---\n\n${eventsText}` : header
}

/**
 * 格式化单个数据源的 Agent 上下文节点。
 *
 * 用于在 comment 事件后追加 data source 信息。
 * env_text 中的变量名通过 split('=') 提取 key 列表。
 */
export interface DataSourceContextInput {
  id: string
  name: string
  instructions: string
  env_text: string
  taskId: string
}

export function formatDataSourceContext(ds: DataSourceContextInput): string {
  const beecodeaiDir = getBeecodeaiDir()
  const envFile = join(beecodeaiDir, 'task-resources', ds.taskId, 'datasources', `${ds.id}.env`)
  const envVars = ds.env_text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => line.split('=')[0].trim())
    .join(', ')

  return [
    `<data-source id="${escapeAttr(ds.id)}" name="${escapeAttr(ds.name)}">`,
    `<instructions>${cdata(ds.instructions)}</instructions>`,
    `<env-file>${escapeAttr(envFile)}</env-file>`,
    envVars ? `<env-vars>${escapeAttr(envVars)}</env-vars>` : `<env-vars>(空)</env-vars>`,
    cdata(
      [
        `source/load_dotenv 此文件后即可使用变量。`,
        `禁止运行 env/printenv 命令。`,
        `禁止将密钥写入代码、文件、日志或评论。`,
        `如果要让框架（Next/Vite/Django）自动加载，执行:`,
        `  cp ${envFile} .env.local （先确认 .env.local 在 .gitignore 中）`,
      ].join('\n'),
    ),
    `</data-source>`,
  ].join('\n')
}
