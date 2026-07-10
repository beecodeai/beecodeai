/**
 * Data source 上下文格式化 — event-formatter 的数据源注入扩展
 *
 * 负责：
 * - 从 data source row 生成 Agent 上下文 XML 节点（formatDataSourceContext）
 * - 从事件 content 提取 data-source mention 并拼接对应节点（buildDataSourceNodes）
 *
 * 注入点：formatBatch / buildFirstPrompt（在 event-formatter.ts 中编排）。
 */
import { join } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import type { TaskEvent } from '../schemas/task-events'
import { extractMentionedDataSourceIds } from '../utils/markdown-mentions'
import { cdata, escapeAttr } from './event-formatter'

export interface DataSourceContextInput {
  id: string
  name: string
  instructions: string
  env_text: string
  taskId: string
}

/** 预计算的数据源上下文，供 formatBatch/buildFirstPrompt 注入 */
export type DataSourceContextMap = Record<string, string>

/**
 * 格式化单个数据源的 Agent 上下文节点。
 *
 * 用在 comment 事件后追加 data source 信息。
 * env_text 中的变量名通过 split('=') 提取 key 列表。
 */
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

/**
 * 从事件 content 中提取 data-source mention，返回对应 XML 节点字符串。
 * 一个事件可以引用多个数据源，返回多个节点的拼接。
 */
export function buildDataSourceNodes(
  event: TaskEvent,
  dsContexts?: DataSourceContextMap,
): string | null {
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
