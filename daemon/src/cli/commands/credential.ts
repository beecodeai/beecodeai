/**
 * credential 子命令组 — Credential 管理
 *
 * beecodeai credential list
 * beecodeai credential get --id <id>
 * beecodeai credential create --name <name> [--repo-id <id>] [--auto-materialize true|false]
 *   [--description <desc>] [--instructions <text>] [--env-file <path>] [--file <path>...]
 * beecodeai credential update --id <id> [--repo-id <id>] [--auto-materialize true|false]
 *   [--name <name>] [--description <desc>] [--instructions <text>]
 *   [--env-file <path>] [--file <path>...] [--delete-file <name>...]
 * beecodeai credential copy --id <id> --repo-id <id> --name <name> [--auto-materialize true|false]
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

function parseBooleanOption(value: string): boolean {
  if (value === 'true') return true
  if (value === 'false') return false
  throw new Error('--auto-materialize 只接受 true 或 false')
}

const CREDENTIAL_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'name' },
  {
    header: 'REPO',
    key: 'repoName',
    format: (v: unknown) => truncate(String(v ?? '-'), 24),
  },
  { header: 'AUTO', key: 'autoMaterializeText' },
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

async function repoNameById(
  serverApiCall: CliCommandServices['serverApiCall'],
): Promise<Map<number, string>> {
  const result = (await serverApiCall('repo/list')) as { items?: Array<Record<string, unknown>> }
  const map = new Map<number, string>()
  for (const repo of result.items ?? []) map.set(Number(repo.id), String(repo.name))
  return map
}

function decorateCredential(
  result: Record<string, unknown>,
  repoNames: Map<number, string>,
): Record<string, unknown> {
  const repoId =
    result.repoId === null || result.repoId === undefined ? null : Number(result.repoId)
  return {
    ...result,
    repoName: repoId === null ? '-' : (repoNames.get(repoId) ?? String(repoId)),
    autoMaterializeText: result.autoMaterialize === true ? '是' : '否',
  }
}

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
  fields.push(['repoName', '归属代码库'])
  fields.push(['autoMaterializeText', '任务启动时自动带上该凭证'])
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
        const [result, repoNames] = await Promise.all([
          serverApiCall('credential/list'),
          repoNameById(serverApiCall),
        ])
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          formatTable(
            items.map((item) => decorateCredential(item, repoNames)),
            CREDENTIAL_LIST_COLUMNS,
            write,
          )
        })
      }),
    )

  // credential get
  ds.command('get')
    .description('获取 Credential 详情（含 envText 与文件元数据）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const [result, repoNames] = await Promise.all([
          serverApiCall('credential/get', { id: opts.id }),
          repoNameById(serverApiCall),
        ])
        output(result, (data) => {
          formatCredentialDetail(
            decorateCredential(data as Record<string, unknown>, repoNames),
            true,
            write,
          )
        })
      }),
    )

  // credential create
  ds.command('create')
    .description('创建 Credential')
    .requiredOption('--name <name>', '名称')
    .option('--repo-id <id>', '归属代码库 ID', parsePositiveId)
    .option('--auto-materialize <bool>', '归属代码库的任务启动时是否自动带上（true/false）')
    .option('--description <desc>', '描述')
    .option('--instructions <text>', '使用说明（AI 可见）')
    .option('--env-file <path>', '从文件读取环境变量文本（.env 格式，内容不进 argv）')
    .option('--env-text <text>', '[兼容] 环境变量文本（.env 格式）')
    .option('--file <path>', '凭证文件（可重复，从文件读取，utf8/base64 自动判断）', collect, [])
    .action(
      withErrorHandling(
        async (opts: {
          name: string
          repoId?: number
          autoMaterialize?: string
          description?: string
          instructions?: string
          envText?: string
          envFile?: string
          file?: string[]
        }) => {
          const params: Record<string, unknown> = { name: opts.name }
          if (opts.repoId !== undefined) params.repoId = opts.repoId
          if (opts.autoMaterialize !== undefined)
            params.autoMaterialize = parseBooleanOption(opts.autoMaterialize)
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
          const [result, repoNames] = await Promise.all([
            serverApiCall('credential/create', params),
            repoNameById(serverApiCall),
          ])
          output(result, (data) => {
            formatCredentialDetail(
              decorateCredential(data as Record<string, unknown>, repoNames),
              false,
              write,
            )
          })
        },
      ),
    )

  // credential update
  ds.command('update')
    .description('更新 Credential（文件为增量语义，未指定的文件保持不变）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .option('--repo-id <id>', '改为归属该代码库（移动）', parsePositiveId)
    .option('--auto-materialize <bool>', '归属代码库的任务启动时是否自动带上（true/false）')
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
          repoId?: number
          autoMaterialize?: string
          name?: string
          description?: string
          instructions?: string
          envText?: string
          envFile?: string
          file?: string[]
          deleteFile?: string[]
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.repoId !== undefined) params.repoId = opts.repoId
          if (opts.autoMaterialize !== undefined)
            params.autoMaterialize = parseBooleanOption(opts.autoMaterialize)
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

          const [result, repoNames] = await Promise.all([
            serverApiCall('credential/update', params),
            repoNameById(serverApiCall),
          ])
          output(result, (data) => {
            formatCredentialDetail(
              decorateCredential(data as Record<string, unknown>, repoNames),
              false,
              write,
            )
          })
        },
      ),
    )

  // credential copy
  ds.command('copy')
    .description('复制 Credential 到另一个代码库（含 envText 与文件）')
    .requiredOption('--id <id>', '源 Credential ID', parsePositiveId)
    .requiredOption('--repo-id <id>', '目标代码库 ID', parsePositiveId)
    .requiredOption('--name <name>', '新名称')
    .option('--auto-materialize <bool>', '目标代码库的任务启动时是否自动带上（true/false）')
    .action(
      withErrorHandling(
        async (opts: { id: number; repoId: number; name: string; autoMaterialize?: string }) => {
          const params: Record<string, unknown> = {
            id: opts.id,
            repoId: opts.repoId,
            name: opts.name,
          }
          if (opts.autoMaterialize !== undefined)
            params.autoMaterialize = parseBooleanOption(opts.autoMaterialize)
          const [result, repoNames] = await Promise.all([
            serverApiCall('credential/copy', params),
            repoNameById(serverApiCall),
          ])
          output(result, (data) => {
            formatCredentialDetail(
              decorateCredential(data as Record<string, unknown>, repoNames),
              false,
              write,
            )
          })
        },
      ),
    )
}
