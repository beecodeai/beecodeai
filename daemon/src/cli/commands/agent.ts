/**
 * agent 子命令组 — Agent 管理
 *
 * beecodeai agent list
 * beecodeai agent get --id <id>
 * beecodeai agent create --name <name> --computer-id <id> --runtime-type <type> [--provider-id <id>] [--builtin-model <model>] [--description <desc>] [--order <n>]
 * beecodeai agent update --id <id> [--name <name>] [--provider-id <id>] [--builtin-model <model>] [--description <desc>] [--message-delivery-script <script>] [--order <n>]
 *
 * Agent 真实返回字段（来自 AgentWithPathsSchema + DB description 列）：
 * id, computerId, runtimeType, name, providerId, description, createdAt, updatedAt
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId } from '../runtime-services'

export const AGENT_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'name', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'PROVIDER', key: 'providerId', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'UPDATED', key: 'updatedAt', format: (v: unknown) => formatTimestamp(v) },
]

export const AGENT_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['name', '名称'],
  ['computerId', 'Computer'],
  ['runtimeType', 'Runtime'],
  ['providerId', 'Provider'],
  ['description', '描述'],
  ['createdAt', '创建时间'],
  ['updatedAt', '更新时间'],
]

export function registerAgentCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling, write } = services
  const agent = addPublicCommand(program, 'agent')

  // agent list
  agent
    .command('list')
    .description('列出 Agents')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('agent/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(items, AGENT_LIST_COLUMNS, write)
        })
      }),
    )

  // agent get
  agent
    .command('get')
    .description('获取 Agent 详情')
    .requiredOption('--id <id>', 'Agent ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('agent/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, AGENT_DETAIL_FIELDS, write)
        })
      }),
    )

  // agent create
  agent
    .command('create')
    .description('创建 Agent')
    .requiredOption('--name <name>', 'Agent 名称')
    .requiredOption('--computer-id <id>', '所属 Computer ID', parsePositiveId)
    .requiredOption('--runtime-type <type>', 'Runtime 类型（claude | codex | codebuddy）')
    .option('--provider-id <id>', '模型供应商 ID', parsePositiveId)
    .option('--builtin-model <model>', 'Runtime 内置模型名称')
    .option('--description <desc>', '描述')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          name: string
          computerId: number
          runtimeType: string
          providerId?: number
          builtinModel?: string
          description?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = {
            name: opts.name,
            computerId: opts.computerId,
            runtimeType: opts.runtimeType,
          }
          if (opts.providerId !== undefined) params.providerId = opts.providerId
          if (opts.builtinModel !== undefined) params.builtinModel = opts.builtinModel
          if (opts.description !== undefined) params.description = opts.description
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('agent/create', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, AGENT_DETAIL_FIELDS, write)
          })
        },
      ),
    )

  // agent update
  agent
    .command('update')
    .description('更新 Agent')
    .requiredOption('--id <id>', 'Agent ID', parsePositiveId)
    .option('--name <name>', '名称')
    .option('--provider-id <id>', '模型供应商 ID', parsePositiveId)
    .option('--builtin-model <model>', 'Runtime 内置模型名称')
    .option('--description <desc>', '描述')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          name?: string
          providerId?: number
          builtinModel?: string
          description?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.providerId !== undefined) params.providerId = opts.providerId
          if (opts.builtinModel !== undefined) params.builtinModel = opts.builtinModel
          if (opts.description !== undefined) params.description = opts.description
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('agent/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, AGENT_DETAIL_FIELDS, write)
          })
        },
      ),
    )
}
