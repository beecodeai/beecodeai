/**
 * credential 子命令组 — Credential 管理
 *
 * beecodeai credential list
 * beecodeai credential get --id <id>
 * beecodeai credential create --name <name> [--description <desc>]
 *   [--instructions <text>] [--env-file <path>] [--file <path>...]
 * beecodeai credential update --id <id> [--name <name>] [--description <desc>]
 *   [--instructions <text>] [--env-file <path>] [--file <path>...] [--delete-file <name>...]
 *
 * 安全边界：
 * - 文件内容只从本地文件读取（--file），不经过 argv；CLI 不向终端输出文件内容
 * - update 文件操作为增量语义：内部 get 完整快照 → 按 name 合并 → 提交完整快照
 * - list/create/update 只展示摘要元数据，不展示 envText 与文件内容
 * - get 返回完整内容（Boss 决策），仍只展示 envText 与文件元数据
 */
import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import type { CliFileInput } from '../credential-files'
import { loadCredentialFile, mergeFileSnapshot } from '../credential-files'
import { formatDetail, formatTable, formatTimestamp, truncate } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId } from '../runtime-services'

/** commander 收集重复选项为数组 */
function collect(value: string, previous: string[]): string[] {
  return previous.concat([value])
}

const CREDENTIAL_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'name' },
  {
    header: 'DESCRIPTION',
    key: 'description',
    format: (v: unknown) => truncate(String(v ?? ''), 40),
  },
  {
    header: 'FILES',
    key: 'files',
    format: (v: unknown) => String((v as unknown[])?.length ?? 0),
  },
  { header: 'UPDATED', key: 'updatedAt', format: (v: unknown) => formatTimestamp(v) },
]

/**
 * 详情输出。
 *
 * @param withEnvText — true 表示 get（含 envText），false 表示 list/create/update（envConfigured）
 */
function formatCredentialDetail(
  result: Record<string, unknown>,
  withEnvText: boolean,
  write: (value: string) => void,
): void {
  const obj: Record<string, unknown> = { ...result }
  obj.files = ((result.files as Array<Record<string, unknown>> | undefined) ?? []).map(
    (f) => `${f.name} (${f.contentEncoding}, ${f.sizeBytes} B)`,
  )
  if (!withEnvText) {
    obj.envText = undefined
  }

  const fields: [string, string][] = [
    ['id', 'ID'],
    ['name', '名称'],
    ['description', '描述'],
    ['instructions', '使用说明'],
  ]
  fields.push(withEnvText ? ['envText', '环境变量'] : ['envConfigured', '环境变量'])
  fields.push(['files', '文件'])
  fields.push(['createdAt', '创建时间'])
  fields.push(['updatedAt', '更新时间'])
  formatDetail(obj, fields, write)
}

/** 加载本地文件（camelCase 内部结构，转 wire 时再映射） */
function loadFiles(paths: string[]): CliFileInput[] {
  return paths.map(loadCredentialFile)
}

export function registerCredentialCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling, write } = services
  const ds = addPublicCommand(program, 'credential')

  // credential list
  ds.command('list')
    .description('列出所有 Credential')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('credential/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(items, CREDENTIAL_LIST_COLUMNS, write)
        })
      }),
    )

  // credential get
  ds.command('get')
    .description('获取 Credential 详情（含 envText 与文件元数据）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('credential/get', { id: opts.id })
        output(result, (data) => {
          formatCredentialDetail(data as Record<string, unknown>, true, write)
        })
      }),
    )

  // credential create
  ds.command('create')
    .description('创建 Credential')
    .requiredOption('--name <name>', '名称')
    .option('--description <desc>', '描述')
    .option('--instructions <text>', '使用说明（AI 可见）')
    .option('--env-file <path>', '从文件读取环境变量文本（.env 格式，内容不进 argv）')
    .option('--env-text <text>', '[兼容] 环境变量文本（.env 格式）')
    .option('--file <path>', '凭证文件（可重复，从文件读取，utf8/base64 自动判断）', collect, [])
    .action(
      withErrorHandling(
        async (opts: {
          name: string
          description?: string
          instructions?: string
          envText?: string
          envFile?: string
          file?: string[]
        }) => {
          const params: Record<string, unknown> = { name: opts.name }
          if (opts.description !== undefined) params.description = opts.description
          if (opts.instructions !== undefined) params.instructions = opts.instructions
          if (opts.envFile !== undefined) params.envText = readFileSync(opts.envFile, 'utf8')
          else if (opts.envText !== undefined) params.envText = opts.envText
          if (opts.file && opts.file.length > 0) {
            params.files = loadFiles(opts.file).map((f) => ({
              name: f.name,
              content: f.content,
              contentEncoding: f.contentEncoding,
            }))
          }
          const result = await serverApiCall('credential/create', params)
          output(result, (data) => {
            formatCredentialDetail(data as Record<string, unknown>, false, write)
          })
        },
      ),
    )

  // credential update
  ds.command('update')
    .description('更新 Credential（文件为增量语义，未指定的文件保持不变）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .option('--name <name>', '名称')
    .option('--description <desc>', '描述')
    .option('--instructions <text>', '使用说明（AI 可见）')
    .option('--env-file <path>', '从文件读取环境变量文本（.env 格式）')
    .option('--env-text <text>', '[兼容] 环境变量文本（.env 格式）')
    .option('--file <path>', '新增/替换文件（可重复，从文件读取）', collect, [])
    .option('--delete-file <name>', '删除文件（可重复）', collect, [])
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          name?: string
          description?: string
          instructions?: string
          envText?: string
          envFile?: string
          file?: string[]
          deleteFile?: string[]
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.description !== undefined) params.description = opts.description
          if (opts.instructions !== undefined) params.instructions = opts.instructions
          if (opts.envFile !== undefined) params.envText = readFileSync(opts.envFile, 'utf8')
          else if (opts.envText !== undefined) params.envText = opts.envText

          // 文件增量：内部 get 完整快照 → 合并 → 提交（合并内容不打印）
          if (
            (opts.file && opts.file.length > 0) ||
            (opts.deleteFile && opts.deleteFile.length > 0)
          ) {
            const existing = (await serverApiCall('credential/get', { id: opts.id })) as {
              files?: Array<{
                name: string
                content: string
                contentEncoding: 'utf8' | 'base64'
              }>
            }
            const existingFiles = (existing.files ?? []).map((f) => ({
              name: f.name,
              content: f.content,
              contentEncoding: f.contentEncoding,
            }))
            const adds = loadFiles(opts.file ?? [])
            params.files = mergeFileSnapshot(existingFiles, adds, opts.deleteFile ?? [])
          }

          if (Object.keys(params).filter((k) => k !== 'id').length === 0) {
            throw new Error('请至少指定一个要更新的字段')
          }

          const result = await serverApiCall('credential/update', params)
          output(result, (data) => {
            formatCredentialDetail(data as Record<string, unknown>, false, write)
          })
        },
      ),
    )
}
