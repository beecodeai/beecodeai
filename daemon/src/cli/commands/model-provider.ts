import { readFile } from 'node:fs/promises'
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
  ['anthropicUrl', 'Anthropic URL'],
  ['openaiUrl', 'OpenAI URL'],
  ['isSupportResponsesApi', '支持 Responses API'],
  ['models', '模型'],
  ['hasApiKey', 'API Key 已配置'],
  ['order', '排序'],
  ['createdAt', '创建时间'],
  ['updatedAt', '更新时间'],
]

function parseModels(value: string): Array<{ id: string }> {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new Error('--models 参数必须是有效的 JSON 字符串数组')
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string'))
    throw new Error('--models 参数必须是 JSON 字符串数组')
  return parsed.map((id) => ({ id }))
}

async function readApiKey(path: string): Promise<string> {
  const value = (await readFile(path, 'utf8')).trim()
  if (!value) throw new Error('API Key 文件不能为空')
  return value
}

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
    .requiredOption('--api-key-file <path>', '从文件读取 API Key')
    .option('--anthropic-url <url>', 'Anthropic 兼容 API 地址')
    .option('--openai-url <url>', 'OpenAI 兼容 API 地址')
    .option('--support-responses-api', '支持 OpenAI Responses API')
    .requiredOption('--models <json>', '模型 ID 的 JSON 字符串数组')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          name: string
          apiKeyFile: string
          anthropicUrl?: string
          openaiUrl?: string
          supportResponsesApi?: boolean
          models: string
          order?: string
        }) => {
          const params: Record<string, unknown> = {
            name: opts.name,
            apiKey: await readApiKey(opts.apiKeyFile),
            anthropicUrl: opts.anthropicUrl,
            openaiUrl: opts.openaiUrl,
            isSupportResponsesApi: opts.supportResponsesApi ?? false,
            models: parseModels(opts.models),
          }
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('modelProvider/create', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS, write)
          })
        },
      ),
    )

  // model-provider update
  mp.command('update')
    .description('更新 Provider')
    .requiredOption('--id <id>', 'Provider ID', parsePositiveId)
    .option('--name <name>', 'Provider 名称')
    .option('--api-key-file <path>', '从文件读取 API Key')
    .option('--anthropic-url <url>', 'Anthropic 兼容 API 地址')
    .option('--openai-url <url>', 'OpenAI 兼容 API 地址')
    .option('--support-responses-api <boolean>', '是否支持 OpenAI Responses API')
    .option('--models <json>', '模型 ID 的 JSON 字符串数组（完整替换）')
    .option('--order <n>', '排序序号')
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          name?: string
          apiKeyFile?: string
          anthropicUrl?: string
          openaiUrl?: string
          supportResponsesApi?: string
          models?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.apiKeyFile !== undefined) params.apiKey = await readApiKey(opts.apiKeyFile)
          if (opts.anthropicUrl !== undefined) params.anthropicUrl = opts.anthropicUrl
          if (opts.openaiUrl !== undefined) params.openaiUrl = opts.openaiUrl
          if (opts.supportResponsesApi !== undefined) {
            if (!['true', 'false'].includes(opts.supportResponsesApi))
              throw new Error('--support-responses-api 只能是 true 或 false')
            params.isSupportResponsesApi = opts.supportResponsesApi === 'true'
          }
          if (opts.models !== undefined) params.models = parseModels(opts.models)
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('modelProvider/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS, write)
          })
        },
      ),
    )
}
