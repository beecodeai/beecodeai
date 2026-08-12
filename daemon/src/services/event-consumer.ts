/**
 * EventConsumer — QueuedTaskEvent → EventBatch 转换层
 *
 * 包装 TurnQueue<QueuedTaskEvent>，产出 EventBatch（含文本 + 延迟 commit）。
 *
 * 核心逻辑（批量消费 + 延迟水位提交）：
 *
 *   while (true):
 *     1. drainAll() 批量取走队列所有事件（阻塞等至少一条）
 *     2. 按 durable checkpoint 去重
 *     3. 合并成一条提示词（首批用 buildFirstPrompt，后续用 formatBatch）
 *     4. yield EventBatch { text, commit() } — commit 只在 prompt() accepted 后调用
 *
 * 为什么水位延迟 commit：
 *  - 旧模型：yield 前 commit → SDK 可靠消费
 *  - 新模型：prompt() 可能返回 dropped/failed → 未 accept 就 commit 会丢消息
 *  - commit() 只在 prompt() 返回 accepted disposition 后调用
 */

import { existsSync } from 'node:fs'
import { getCredential, listCredentialFileMeta } from '../db/credentials'
import { getDatabase } from '../db/database'
import { getRepo } from '../db/repos'
import { advanceConsumedEventId, getOrCreateSessionCheckpoint } from '../db/session-checkpoints'
import { getTask } from '../db/tasks'
import type { TaskEvent } from '../schemas/task-events'
import type { QueuedTaskEvent, TurnQueue } from '../session/turn-queue'
import { extractMentionedCredentialIds, extractMentionedRepoIds } from '../utils/markdown-mentions'
import { type CredentialContextMap, formatCredentialContext } from './event-credential-context'
import { buildFirstPrompt, type FirstPromptContext } from './event-first-prompt'
import { formatBatch } from './event-formatter'
import {
  formatReferencedRepoContext,
  type ReferencedRepoContextMap,
} from './event-referenced-repo-context'
import { taskReferencedRepoDir } from './task-paths'
import { expandTilde } from './workdir'

/** consumeEvents 产出的一批事件 */
export interface EventBatch {
  /** 格式化后的提示词文本 */
  text: string
  /** 本批次最大 event ID（含被过滤的事件） */
  maxEventId: number
  /**
   * 提交水位：只在 prompt() 返回 accepted disposition 后调用。
   * 调用后 advanceConsumedEventId 推进本地 durable checkpoint。
   */
  commit(): void
}

/**
 * 从一批事件中提取所有 credential mention，构建 CredentialContextMap。
 * 每个 credential 的节点只生成一次（去重）。
 */
function buildCredentialContextMap(events: TaskEvent[], taskId: string): CredentialContextMap {
  const db = getDatabase()
  const dsIds = new Set<string>()
  for (const event of events) {
    const content = (event as { content?: string }).content
    if (content) {
      for (const id of extractMentionedCredentialIds(content)) {
        dsIds.add(id)
      }
    }
  }
  const map: CredentialContextMap = {}
  for (const id of dsIds) {
    const ds = getCredential(db, id)
    if (ds) {
      let files: Array<{ name: string }> = []
      try {
        files = listCredentialFileMeta(db, id).map((file) => ({ name: file.name }))
      } catch (e) {
        console.error(`[event-consumer] Failed to load files for credential ${id}:`, e)
      }
      map[id] = formatCredentialContext({
        id: ds.id,
        name: ds.name,
        instructions: ds.instructions,
        env_text: ds.env_text,
        taskId,
        files,
      })
    }
  }
  return map
}

/**
 * 从一批事件中提取所有 repo mention，构建 ReferencedRepoContextMap。
 * 每个 repo 的节点只生成一次（去重）。
 *
 * 按 repo 类型正确解析路径，不与 handleCommentCreate 的克隆逻辑重复判断：
 * - local_path：直接用 repo.local_path（展开 ~），不查 clone 目录
 * - 自引用（与任务所属 repo 相同）：跳过（Agent 就在那个 repo 里工作）
 * - git（有 git_url）：查 clone 目录是否存在
 * - git（无 git_url）：无法 clone，返回 error
 * - repo 不存在：跳过
 */
// exported for testing
export function buildReferencedRepoContextMap(
  events: TaskEvent[],
  taskId: string,
): ReferencedRepoContextMap {
  const db = getDatabase()

  const repoIds = new Set<string>()
  for (const event of events) {
    const content = (event as { content?: string }).content
    if (content) {
      for (const id of extractMentionedRepoIds(content)) {
        repoIds.add(id)
      }
    }
  }
  if (repoIds.size === 0) return {}

  const task = getTask(db, taskId)
  const taskRepoId = task?.repo_id ?? ''

  const map: ReferencedRepoContextMap = {}
  for (const id of repoIds) {
    // 自引用跳过（Agent 已在当前 repo 工作）
    if (id === taskRepoId) continue

    const repo = getRepo(db, id)
    if (!repo) continue

    if (repo.repo_type === 'local_path' && repo.local_path) {
      // local_path：直接用本地路径
      const expanded = expandTilde(repo.local_path)
      map[id] = formatReferencedRepoContext({
        repoId: id,
        path: existsSync(expanded) ? expanded : null,
        error: existsSync(expanded) ? null : `引用代码库 "${id}" 的本地路径不存在: ${expanded}`,
        repo,
      })
    } else if (repo.repo_type === 'git') {
      if (!repo.git_url) {
        // git 类型但无 git_url：无法使用
        map[id] = formatReferencedRepoContext({
          repoId: id,
          path: null,
          error: `引用代码库 "${id}" 未配置 git_url，无法克隆`,
          repo,
        })
      } else {
        // 正常 git 类型：查 clone 目录
        const targetDir = taskReferencedRepoDir(taskId, id)
        map[id] = formatReferencedRepoContext({
          repoId: id,
          path: existsSync(targetDir) ? targetDir : null,
          error: existsSync(targetDir) ? null : '代码库尚未克隆完成',
          repo,
        })
      }
    }
  }
  return map
}

export interface ConsumeEventsOptions {
  sessionId: string
  agentId: string
  turnQueue: TurnQueue<QueuedTaskEvent>
  firstPromptContext: FirstPromptContext
  onCommitted?(maxEventId: number): void
}

/**
 * 消费 TurnQueue<TaskEvent>，产出 EventBatch（含延迟 commit）。
 *
 * 调用方：prompt driver 循环 → 逐批调 session.prompt()
 * → accepted → batch.commit()（推进水位）
 * → dropped/failed → 不 commit（消息可在 resume 后重新读到）
 */
export async function* consumeEvents(opts: ConsumeEventsOptions): AsyncGenerator<EventBatch> {
  const { sessionId, agentId, turnQueue, firstPromptContext, onCommitted } = opts
  let hasDeliveredFirst = firstPromptContext?.isResume ?? false
  let lastConsumed = getOrCreateSessionCheckpoint(getDatabase(), sessionId).last_consumed_event_id

  while (true) {
    const batch = await turnQueue.drainAll()
    if (batch.length === 0) return

    // 实时获取，与 reply-reminder.ts checkReplyReminder 同源同时刻
    const task = getTask(getDatabase(), firstPromptContext.task.id)
    const isSoleAgent = task?.agent_ids?.length === 1

    // 保存批量处理前的水位，供 commit 判断是否推进
    const previousLastConsumed = lastConsumed

    // 分离合成 prompt 和真实事件
    const syntheticTexts: string[] = []
    const realItems: Extract<QueuedTaskEvent, { kind: 'task-event' }>[] = []
    for (const item of batch) {
      if (item.kind === 'synthetic-prompt') {
        syntheticTexts.push(item.text)
      } else {
        realItems.push(item)
      }
    }

    // 过滤 + 去重（仅真实事件）
    const filtered: TaskEvent[] = []
    const attachmentPaths: Record<string, string> = {}
    for (const item of realItems) {
      if (item.event.id <= lastConsumed) continue
      lastConsumed = item.event.id
      Object.assign(attachmentPaths, item.attachmentPaths)
      filtered.push(item.event)
    }

    // maxEventId 覆盖 batch 中所有真实事件
    // synthetic prompt 不参与水位计算（id 为 0 不影响 Math.max）
    const maxEventId =
      realItems.length > 0
        ? Math.max(lastConsumed, realItems[realItems.length - 1].event.id)
        : lastConsumed

    // 合成 prompt 文本拼到 prompt 末尾
    const syntheticSuffix = syntheticTexts.length > 0 ? `\n\n${syntheticTexts.join('\n\n')}` : ''

    if (filtered.length === 0 && syntheticTexts.length === 0) continue

    // 生成提示词
    let prompt: string
    if (filtered.length > 0) {
      const taskId = firstPromptContext.task.id
      const dsContexts = buildCredentialContextMap(filtered, taskId)
      const repoContexts = buildReferencedRepoContextMap(filtered, taskId)
      if (!hasDeliveredFirst) {
        hasDeliveredFirst = true
        prompt = buildFirstPrompt(
          filtered,
          agentId,
          firstPromptContext,
          dsContexts,
          repoContexts,
          isSoleAgent,
          attachmentPaths,
        )
      } else {
        prompt = formatBatch(
          filtered,
          agentId,
          dsContexts,
          repoContexts,
          isSoleAgent,
          attachmentPaths,
        )
      }
    } else {
      // 仅有合成 prompt，无真实事件
      prompt = ''
    }

    // 拼接合成 prompt
    if (syntheticSuffix) {
      prompt = prompt ? prompt + syntheticSuffix : syntheticSuffix.slice(2) // 去掉开头的 \n\n
    }

    // 延迟 commit：只在 batch 含真实事件且水位推进时才写 DB
    // synthetic-only batch 的 maxEventId === previousLastConsumed → 跳过
    let committed = false
    const commit = (): void => {
      if (committed) return
      if (maxEventId > previousLastConsumed) {
        advanceConsumedEventId(getDatabase(), sessionId, maxEventId)
        onCommitted?.(maxEventId)
      }
      committed = true
    }

    yield { text: prompt, maxEventId, commit }
  }
}
