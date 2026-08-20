import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId } from '../runtime-services'

const PROVIDER_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'name' },
  { header: 'UPDATED', key: 'updatedAt', format: (v: unknown) => formatTimestamp(v) },
]

const PROVIDER_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['name', '名称'],
  ['env', '环境变量'],
  ['order', '排序'],
  ['createdAt', '创建时间'],
  ['updatedAt', '更新时间'],
]

export function registerModelProviderCommands(
  program: Command,
  services: CliCommandServices,
): void {
  const { output, serverApiCall, withErrorHandling, write } = services
  const mp = addPublicCommand(program, 'model-provider')

  // model-provider list
  mp.command('list')
    .description('列出所有 Provider')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('modelProvider/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(items, PROVIDER_LIST_COLUMNS, write)
        })
      }),
    )

  // model-provider get
  mp.command('get')
    .description('获取 Provider 详情')
    .requiredOption('--id <id>', 'Provider ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('modelProvider/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS, write)
        })
      }),
    )

  // model-provider create
  mp.command('create')
    .description('创建 Provider')
    .requiredOption('--name <name>', 'Provider 名称')
    .option('--env <json>', '环境变量（JSON 对象，如 \'{"OPENAI_API_KEY":"sk-..."}\'）')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(async (opts: { name: string; env?: string; order?: string }) => {
        const params: Record<string, unknown> = { name: opts.name }
        if (opts.env) {
          try {
            params.env = JSON.parse(opts.env)
          } catch {
            throw new Error('--env 参数必须是有效的 JSON 对象')
          }
        }
        if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
        const result = await serverApiCall('modelProvider/create', params)
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS, write)
        })
      }),
    )

  // model-provider update
  mp.command('update')
    .description('更新 Provider')
    .requiredOption('--id <id>', 'Provider ID', parsePositiveId)
    .option('--name <name>', 'Provider 名称')
    .requiredOption('--env <json>', '环境变量（JSON 对象，完整替换）')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: { id: number; name?: string; env: string; order?: string }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          try {
            params.env = JSON.parse(opts.env)
          } catch {
            throw new Error('--env 参数必须是有效的 JSON 对象')
          }
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('modelProvider/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS, write)
          })
        },
      ),
    )
}
