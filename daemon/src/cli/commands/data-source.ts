/**
 * data-source 子命令组 — Data Source 管理
 *
 * beecodeai data-source list
 * beecodeai data-source get --id <slug>
 * beecodeai data-source create --id <slug> [--name <name>] [--description <desc>] [--instructions <text>] [--env-text <text>]
 * beecodeai data-source update --id <slug> [--name <name>] [--description <desc>] [--instructions <text>] [--env-text <text>]
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp, truncate } from '../formatter'
import { apiCall, output, withErrorHandling } from '../shared'

const DATA_SOURCE_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'name' },
  {
    header: 'DESCRIPTION',
    key: 'description',
    format: (v: unknown) => truncate(String(v ?? ''), 40),
  },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

const DATA_SOURCE_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['name', '名称'],
  ['description', '描述'],
  ['instructions', '使用说明'],
  ['env_text', '环境变量'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
]

export function registerDataSourceCommands(program: Command): void {
  const ds = program.command('data-source').description('Data Source 管理')

  // data-source list
  ds.command('list')
    .description('列出所有 Data Source')
    .action(
      withErrorHandling(async () => {
        const result = await apiCall('data-source/list')
        output(result, (data) => {
          formatTable(data as Record<string, unknown>[], DATA_SOURCE_LIST_COLUMNS)
        })
      }),
    )

  // data-source get
  ds.command('get')
    .description('获取 Data Source 详情')
    .requiredOption('--id <slug>', 'Data Source ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await apiCall('data-source/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, DATA_SOURCE_DETAIL_FIELDS)
        })
      }),
    )

  // data-source create
  ds.command('create')
    .description('创建 Data Source')
    .requiredOption('--id <slug>', 'Data Source ID（slug 格式）')
    .option('--name <name>', '名称')
    .option('--description <desc>', '描述')
    .option('--instructions <text>', '使用说明（AI 可见）')
    .option('--env-text <text>', '环境变量文本（.env 格式）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          name?: string
          description?: string
          instructions?: string
          envText?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.description !== undefined) params.description = opts.description
          if (opts.instructions !== undefined) params.instructions = opts.instructions
          if (opts.envText !== undefined) params.env_text = opts.envText
          const result = await apiCall('data-source/create', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, DATA_SOURCE_DETAIL_FIELDS)
          })
        },
      ),
    )

  // data-source update
  ds.command('update')
    .description('更新 Data Source')
    .requiredOption('--id <slug>', 'Data Source ID')
    .option('--name <name>', '名称')
    .option('--description <desc>', '描述')
    .option('--instructions <text>', '使用说明（AI 可见）')
    .option('--env-text <text>', '环境变量文本（.env 格式）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          name?: string
          description?: string
          instructions?: string
          envText?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.description !== undefined) params.description = opts.description
          if (opts.instructions !== undefined) params.instructions = opts.instructions
          if (opts.envText !== undefined) params.env_text = opts.envText
          const result = await apiCall('data-source/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, DATA_SOURCE_DETAIL_FIELDS)
          })
        },
      ),
    )
}
