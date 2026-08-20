/**
 * collection 子命令组 — 项目分组管理
 *
 * beecodeai collection list
 * beecodeai collection get --id <n>
 * beecodeai collection create --name <name> [--repo-ids <a,b,c>]
 * beecodeai collection update --id <n> [--name <name>] [--repo-ids <a,b,c>] [--order <n>]
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId } from '../runtime-services'

const COLLECTION_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'name' },
  {
    header: 'REPOS',
    key: 'repoIds',
    format: (v: unknown) => (Array.isArray(v) ? v.join(', ') : '-'),
  },
  { header: 'UPDATED', key: 'updatedAt', format: (v: unknown) => formatTimestamp(v) },
]

const COLLECTION_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['name', '名称'],
  ['repoIds', '关联项目'],
  ['order', '排序'],
  ['createdAt', '创建时间'],
  ['updatedAt', '更新时间'],
]

export function registerCollectionCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling, write } = services
  const col = addPublicCommand(program, 'collection')

  // collection list
  col
    .command('list')
    .description('列出所有分组')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('collection/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(items, COLLECTION_LIST_COLUMNS, write)
        })
      }),
    )

  // collection get
  col
    .command('get')
    .description('获取分组详情')
    .requiredOption('--id <id>', 'Collection ID（数字）', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('collection/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, COLLECTION_DETAIL_FIELDS, write)
        })
      }),
    )

  // collection create
  col
    .command('create')
    .description('创建分组')
    .requiredOption('--name <name>', '分组名称')
    .option('--repo-ids <ids>', '关联项目 ID（逗号分隔）')
    .action(
      withErrorHandling(async (opts: { name: string; repoIds?: string }) => {
        const params: Record<string, unknown> = { name: opts.name }
        if (opts.repoIds) {
          params.repoIds = opts.repoIds.split(',').map(parsePositiveId)
        }
        const result = await serverApiCall('collection/create', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, COLLECTION_DETAIL_FIELDS, write)
        })
      }),
    )

  // collection update
  col
    .command('update')
    .description('更新分组')
    .requiredOption('--id <id>', 'Collection ID（数字）', parsePositiveId)
    .option('--name <name>', '新名称')
    .option('--repo-ids <ids>', '关联项目 ID（逗号分隔）')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: { id: number; name?: string; repoIds?: string; order?: string }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.repoIds !== undefined) {
            params.repoIds = opts.repoIds.split(',').map(parsePositiveId)
          }
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('collection/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, COLLECTION_DETAIL_FIELDS, write)
          })
        },
      ),
    )
}
