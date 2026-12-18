import { readFile } from 'node:fs/promises'
import type { Command } from 'commander'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, invalidParams, parsePositiveId } from '../runtime-services'

const PROVIDER_LIST_FIELDS = ['id', 'name', 'updatedAt'] as const

const PROVIDER_DETAIL_FIELDS = [
  'id',
  'name',
  'anthropicUrl',
  'openaiUrl',
  'geminiUrl',
  'isSupportResponsesApi',
  'models',
  'hasApiKey',
  'order',
  'createdAt',
  'updatedAt',
] as const

function parseModels(value: string): Array<{ id: string }> {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw invalidParams('--models 参数必须是有效的 JSON 字符串数组')
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string'))
    throw invalidParams('--models 参数必须是 JSON 字符串数组')
  return parsed.map((id) => ({ id }))
}

async function readApiKey(path: string): Promise<string> {
  const value = (await readFile(path, 'utf8')).trim()
  if (!value) throw invalidParams('API Key 文件不能为空')
  return value
}

export function registerModelProviderCommands(
  program: Command,
  services: CliCommandServices,
): void {
  const { output, serverApiCall, withErrorHandling } = services
  const mp = addPublicCommand(program, 'model-provider')

  // model-provider list
  mp.command('list')
    .description('列出所有 Provider')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('modelProvider/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          return { items: pickList(items, PROVIDER_LIST_FIELDS) }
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
        output(result, (data) =>
          pickFields(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS),
        )
      }),
    )

  // model-provider reveal：唯一明文入口
  mp.command('reveal')
    .description('显式查看模型配置的 apiKey（唯一明文入口；仅用户或特权执行者）')
    .requiredOption('--id <id>', 'Provider ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('modelProvider/reveal', { id: opts.id })
        output(result, (data) =>
          pickFields(data as Record<string, unknown>, ['id', 'apiKey', 'hasApiKey', 'updatedAt']),
        )
      }),
    )

  // model-provider create
  mp.command('create')
    .description('创建 Provider')
    .requiredOption('--name <name>', 'Provider 名称')
    .requiredOption('--api-key-file <path>', '从文件读取 API Key')
    .option('--anthropic-url <url>', 'Anthropic 兼容 API 地址')
    .option('--openai-url <url>', 'OpenAI API 地址')
    .option('--gemini-url <url>', 'Gemini API 地址')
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
          geminiUrl?: string
          supportResponsesApi?: boolean
          models: string
          order?: string
        }) => {
          const params: Record<string, unknown> = {
            name: opts.name,
            apiKey: await readApiKey(opts.apiKeyFile),
            anthropicUrl: opts.anthropicUrl,
            openaiUrl: opts.openaiUrl,
            geminiUrl: opts.geminiUrl,
            isSupportResponsesApi: opts.supportResponsesApi ?? false,
            models: parseModels(opts.models),
          }
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('modelProvider/create', params)
          output(result, (data) =>
            pickFields(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS),
          )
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
    .option('--openai-url <url>', 'OpenAI API 地址')
    .option('--gemini-url <url>', 'Gemini API 地址')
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
          geminiUrl?: string
          supportResponsesApi?: string
          models?: string
          order?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.apiKeyFile !== undefined) params.apiKey = await readApiKey(opts.apiKeyFile)
          if (opts.anthropicUrl !== undefined) params.anthropicUrl = opts.anthropicUrl
          if (opts.openaiUrl !== undefined) params.openaiUrl = opts.openaiUrl
          if (opts.geminiUrl !== undefined) params.geminiUrl = opts.geminiUrl
          if (opts.supportResponsesApi !== undefined) {
            if (!['true', 'false'].includes(opts.supportResponsesApi))
              throw invalidParams('--support-responses-api 只能是 true 或 false')
            params.isSupportResponsesApi = opts.supportResponsesApi === 'true'
          }
          if (opts.models !== undefined) params.models = parseModels(opts.models)
          if (opts.order !== undefined) params.order = parseInt(opts.order, 10)
          const result = await serverApiCall('modelProvider/update', params)
          output(result, (data) =>
            pickFields(data as Record<string, unknown>, PROVIDER_DETAIL_FIELDS),
          )
        },
      ),
    )
}
