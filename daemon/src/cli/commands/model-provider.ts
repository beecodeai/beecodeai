/**
 * model-provider 子命令组 — 模型供应商管理
 *
 * beecodeai model-provider list
 * beecodeai model-provider get --id <slug>
 * beecodeai model-provider create --id <slug> [--env <json>] [--order <n>]
 * beecodeai model-provider update --id <slug> --env <json> [--order <n>]
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import {
  daemonApiCall,
  output,
  requireSessionId,
  serverApiCall,
  withErrorHandling,
} from '../shared'

const PROVIDER_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

const PROVIDER_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['env', '环境变量'],
  ['order', '排序'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
]

export function registerModelProviderCommands(program: Command): void {
  const mp = program.command('model-provider').description('模型供应商管理')

  // model-provider list
  mp.command('list')
    .description('列出所有 Provider')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('model-provider/list')
        output(result, (data) => {
          formatTable(data as Record<string, unknown>[], PROVIDER_LIST_COLUMNS)
        })
      }),
    )

  // model-provider get
  mp.command('get')
    .description('获取 Provider 详情')
    .requiredOption('--id <slug>', 'Provider ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('model-provider/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS)
        })
      }),
    )

  // model-provider create
  mp.command('create')
    .description('创建 Provider')
    .requiredOption('--id <slug>', 'Provider ID')
    .option('--env <json>', '环境变量（JSON 对象，如 \'{"OPENAI_API_KEY":"sk-..."}\'）')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(async (opts: { id: string; env?: string; order?: string }) => {
        const params: Record<string, unknown> = { id: opts.id }
        if (opts.env) {
          try {
            params.env = JSON.parse(opts.env)
          } catch {
            throw new Error('--env 参数必须是有效的 JSON 对象')
          }
        }
        if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
        const result = await serverApiCall('model-provider/create', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS)
        })
      }),
    )

  // model-provider update
  mp.command('update')
    .description('更新 Provider')
    .requiredOption('--id <slug>', 'Provider ID')
    .requiredOption('--env <json>', '环境变量（JSON 对象，完整替换）')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(async (opts: { id: string; env: string; order?: string }) => {
        const params: Record<string, unknown> = { id: opts.id }
        try {
          params.env = JSON.parse(opts.env)
        } catch {
          throw new Error('--env 参数必须是有效的 JSON 对象')
        }
        if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
        const result = await serverApiCall('model-provider/update', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS)
        })
      }),
    )
  mp.command('self-test')
    .description('在本机 Daemon 测试 Provider')
    .requiredOption('--provider-id <slug>', 'Provider ID')
    .action(
      withErrorHandling(async (opts: { providerId: string }) => {
        const result = await daemonApiCall('daemon/runtime/provider-self-test', {
          session_id: requireSessionId(),
          provider_id: opts.providerId,
        })
        output(result, (data) => {
          console.log(JSON.stringify(data, null, 2))
        })
      }),
    )
}
