/**
 * Referenced repo 上下文格式化 — event-formatter 的代码库引用注入扩展
 *
 * 负责：
 * - 从 ReferencedRepoResult 生成 Agent 上下文 XML 节点（formatReferencedRepoContext）
 * - 从事件 content 提取 repo mention 并拼接对应节点（buildReferencedRepoNodes）
 *
 * 注入点：formatBatch（在 event-formatter.ts 中编排）。
 * 模式与 event-data-source-context.ts 完全对齐。
 */

import type { TaskEvent } from '../schemas/task-events'
import { extractMentionedRepoIds } from '../utils/markdown-mentions'
import { cdata, escapeAttr } from './event-formatter'
import type { ReferencedRepoResult } from './referenced-repo-cloner'

/** 预计算的引用代码库上下文，供 formatBatch 注入 */
export type ReferencedRepoContextMap = Record<string, string>

/**
 * 格式化单个引用代码库的 Agent 上下文节点。
 *
 * 仅暴露 repo 元信息和本地路径，不包含敏感信息。
 * 失败/不存在的 repo 不生成节点（由调用方在 build 时跳过）。
 */
export function formatReferencedRepoContext(result: ReferencedRepoResult): string {
  const { repoId, path, error, repo } = result
  const desc = repo?.description ? `\n  <description>${cdata(repo.description)}</description>` : ''
  const gitUrl = repo?.git_url ? `\n  <git-url>${escapeAttr(repo.git_url)}</git-url>` : ''
  const branch = repo?.branch ? `\n  <branch>${escapeAttr(repo.branch)}</branch>` : ''
  const pathStr = path ? `\n  <path>${escapeAttr(path)}</path>` : ''

  if (!path) {
    // 克隆失败或无路径 → 输出具体错误信息（如有）或泛化提示
    const errMsg = error || '代码库引用失败，无法读取。请联系 Boss 检查 repo 配置。'
    return [
      `<referenced-repo id="${escapeAttr(repoId)}">`,
      `  <error>${cdata(errMsg)}</error>`,
      `</referenced-repo>`,
    ].join('\n')
  }

  return [
    `<referenced-repo id="${escapeAttr(repoId)}">`,
    `${pathStr}${gitUrl}${branch}${desc}`,
    `  <instructions>${cdata('此代码库为只读引用，用于查看代码。使用 Read 工具读取文件。如需修改此代码库，请在对应代码库中创建独立任务跟进。')}</instructions>`,
    `</referenced-repo>`,
  ].join('\n')
}

/**
 * 从事件 content 中提取 repo mention，返回对应 XML 节点字符串。
 * 一个事件可以引用多个代码库，返回多个节点的拼接。
 * 未找到对应 repo context 的 mention 静默跳过（repo 不存在/自引用/克隆失败）。
 */
export function buildReferencedRepoNodes(
  event: TaskEvent,
  repoContexts?: ReferencedRepoContextMap,
): string | null {
  if (!repoContexts || Object.keys(repoContexts).length === 0) return null
  const content = (event as { content?: string }).content
  if (!content) return null

  const repoIds = extractMentionedRepoIds(content)
  if (repoIds.length === 0) return null

  return repoIds
    .filter((id) => repoContexts[id])
    .map((id) => repoContexts[id])
    .join('\n')
}
