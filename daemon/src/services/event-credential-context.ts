/**
 * Credential 上下文格式化 — event-formatter 的凭据注入扩展
 *
 * 负责：
 * - 从 credential row 生成 Agent 上下文 XML 节点（formatCredentialContext）
 * - 从事件 content 提取 credential mention 并拼接对应节点（buildCredentialNodes）
 *
 * 注入点：formatBatch / buildFirstPrompt（在 event-formatter.ts 中编排）。
 */

import { getCredential } from '../db/credentials'
import { getDatabase } from '../db/database'
import type { TaskEvent } from '../schemas/task-events'
import { extractMentionedCredentialIds } from '../utils/markdown-mentions'
import { cdata, escapeAttr } from './event-formatter'

export interface CredentialContextInput {
  id: string
  name: string
  instructions: string
  env_text: string
  taskId: string
}

/** 预计算的凭据上下文，供 formatBatch/buildFirstPrompt 注入 */
export type CredentialContextMap = Record<string, string>

/**
 * 格式化单个凭据的 Agent 上下文节点。
 *
 * 用在 comment 事件后追加 credential 信息。
 * env_text 中的变量名通过 split('=') 提取 key 列表。
 */
export function formatCredentialContext(ds: CredentialContextInput): string {
  const envFile = `\${BEECODEAI_TASK_DIR}/credentials/${ds.id}.env`
  const envVars = ds.env_text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && line.includes('='))
    .map((line) => line.split('=')[0].trim())
    .join(', ')

  return [
    `<credential id="${escapeAttr(ds.id)}" name="${escapeAttr(ds.name)}">`,
    `<instructions>${cdata(ds.instructions)}</instructions>`,
    `<env-file>${escapeAttr(envFile)}</env-file>`,
    envVars ? `<env-vars>${escapeAttr(envVars)}</env-vars>` : `<env-vars>(空)</env-vars>`,
    cdata(
      [
        `source 此文件后即可使用变量。BEECODEAI_TASK_DIR 为 daemon 自动注入的环境变量，指向当前任务数据目录。`,
        `禁止运行 env/printenv 命令。`,
        `禁止将密钥写入代码、文件、日志或评论。`,
        `如果要让框架（Next/Vite/Django）自动加载，执行:`,
        `  cp ${envFile} .env.local （先确认 .env.local 在 .gitignore 中）`,
      ].join('\n'),
    ),
    `</credential>`,
  ].join('\n')
}

/**
 * 从事件 content 中提取 credential mention，返回对应 XML 节点字符串。
 * 一个事件可以引用多个凭据，返回多个节点的拼接。
 */
export function buildCredentialNodes(
  event: TaskEvent,
  dsContexts?: CredentialContextMap,
): string | null {
  if (!dsContexts) return null
  const content = (event as { content?: string }).content
  if (!content) return null

  const dsIds = extractMentionedCredentialIds(content)
  if (dsIds.length === 0) return null

  return dsIds
    .filter((id) => dsContexts[id])
    .map((id) => dsContexts[id])
    .join('\n')
}

/**
 * 构建 credential 列表的 XML 上下文区块（与评论里临时 @ 的 credential 节点格式一致）。
 *
 * 放在首个提示词的 `## 当前任务` header 之后，包裹在指定的 XML 容器内。
 *
 * - 仅包含仍存在的 credential（被删的 id 通过 getCredential 判空后跳过，无需级联删除）。
 * - 节点内容仍只暴露 instructions / env-file 路径 / env-vars 变量名，不含 env_text 值。
 * - 无有效凭据时返回空串。
 *
 * @param ids — credential ID 列表
 * @param taskId — 所属任务 ID
 * @param containerTag — XML 容器标签名（如 'repo-credentials' / 'task-credentials'）
 */
export function buildCredentialSection(
  ids: string[],
  taskId: string,
  containerTag: string,
): string {
  if (!ids.length) return ''
  const db = getDatabase()
  const nodes = ids
    .map((id) => {
      const ds = getCredential(db, id)
      if (!ds) return null
      return formatCredentialContext({
        id: ds.id,
        name: ds.name,
        instructions: ds.instructions,
        env_text: ds.env_text,
        taskId,
      })
    })
    .filter((n): n is string => n !== null)
    .join('\n')
  if (!nodes) return ''
  return `<${containerTag}>\n${nodes}\n</${containerTag}>`
}

/**
 * 构建 repo 关联凭据的 XML 上下文区块（与评论里临时 @ 的 credential 节点格式一致）。
 *
 * 放在首个提示词的 `## 当前任务` header 之后，包裹在 `<repo-credentials>` 容器内，
 * 让 Agent 清楚这些是「代码库默认可用、无需在任务中 @」的凭据。
 *
 * - 仅包含仍存在的 credential（被删的 id 通过 getCredential 判空后跳过，无需级联删除）。
 * - 节点内容仍只暴露 instructions / env-file 路径 / env-vars 变量名，不含 env_text 值。
 * - 无有效凭据时返回空串。
 */
export function buildRepoCredentialSection(ids: string[], taskId: string): string {
  return buildCredentialSection(ids, taskId, 'repo-credentials')
}
