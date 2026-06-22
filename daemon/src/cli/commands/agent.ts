/**
 * agent 子命令组 — Agent 查询（只读）
 *
 * beecodeai agent list
 * beecodeai agent get --id <slug>
 *
 * Agent 真实返回字段（来自 AgentWithPathsSchema + DB description 列）：
 * id, display_name, provider_id, description, deleted_at, created_at, updated_at
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { apiCall, output, withErrorHandling } from '../shared'

export const AGENT_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'display_name', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'PROVIDER', key: 'provider_id', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

export const AGENT_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['display_name', '名称'],
  ['provider_id', 'Provider'],
  ['description', '描述'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
]

export function registerAgentCommands(program: Command): void {
  const agent = program.command('agent').description('Agent 查询')

  // agent list
  agent
    .command('list')
    .description('列出 Agents')
    .action(
      withErrorHandling(async () => {
        const result = await apiCall('agent/list')
        output(result, (data) => {
          formatTable(data as Record<string, unknown>[], AGENT_LIST_COLUMNS)
        })
      }),
    )

  // agent get
  agent
    .command('get')
    .description('获取 Agent 详情')
    .requiredOption('--id <slug>', 'Agent ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await apiCall('agent/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, AGENT_DETAIL_FIELDS)
        })
      }),
    )
}
