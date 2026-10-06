/**
 * credential 子命令组 — Credential 管理
 *
 * beecodeai credential list
 * beecodeai credential get --id <id>
 * beecodeai credential create --name <name> [--repo-id <id>]
 *   [--description <desc>] [--instructions <text>] [--env-file <path>] [--file <path>...]
 * beecodeai credential update --id <id>
 *   [--name <name>] [--description <desc>] [--instructions <text>]
 *   [--env-file <path>] [--file <path>...] [--delete-file <name>...]
 * beecodeai credential copy --id <id> --repo-id <id> --name <name> [--auto-materialize true|false]
 *
 * 安全边界：
 * - 文件内容只从本地文件读取（--file），不经过 argv；CLI 不向终端输出文件内容
 * - update 文件操作为增量语义：--file 走 upsertFiles（按规范化名 upsert）、--delete-file 按文件 id 走 removeFiles
 * - list/create/update/get 只展示元数据；envText 只在显式 `credential reveal` 输出
 * - reveal 是唯一明文入口；仍不向终端打印文件正文
 */
import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import type { CliFileInput } from '../credential-files'
import { loadCredentialFile } from '../credential-files'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId } from '../runtime-services'

/** commander 收集重复选项为数组 */
function collect(value: string, previous: string[]): string[] {
  return previous.concat([value])
}

const CREDENTIAL_SUMMARY_FIELDS = [
  'id',
  'name',
  'description',
  'instructions',
  'scope',
  'ownerUserId',
  'ownerName',
  'ownerRepoId',
  'ownerRepoName',
  'repoId',
  'autoMaterialize',
  'canManage',
  'frozen',
  'envConfigured',
  'createdAt',
  'updatedAt',
] as const

const CREDENTIAL_DETAIL_FIELDS = [
  'id',
  'name',
  'description',
  'instructions',
  'scope',
  'ownerUserId',
  'ownerName',
  'ownerRepoId',
  'ownerRepoName',
  'repoId',
  'autoMaterialize',
  'canManage',
  'frozen',
  'createdAt',
  'updatedAt',
] as const

/** Credential 文件只投影元数据；content 正文永不进入默认输出。 */
const CREDENTIAL_FILE_FIELDS = [
  'id',
  'name',
  'contentEncoding',
  'sizeBytes',
  'createdAt',
  'updatedAt',
] as const

function pickCredentialFiles(value: unknown): unknown {
  if (!Array.isArray(value)) return value
  return pickList(value as Record<string, unknown>[], CREDENTIAL_FILE_FIELDS)
}

/** Credential 详情：字段投影 + 文件只保留元数据（丢弃 content 正文）。 */
function projectCredentialDetail(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  const obj = value as Record<string, unknown>
  return { ...pickFields(obj, fields), files: pickCredentialFiles(obj.files) }
}

/** 加载本地文件（camelCase 内部结构，转 wire 时再映射） */
function loadFiles(paths: string[]): CliFileInput[] {
  return paths.map(loadCredentialFile)
}

export function registerCredentialCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const ds = addPublicCommand(program, 'credential')

  // credential list
  ds.command('list')
    .description('列出所有 Credential')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('credential/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          return { items: pickList(items, CREDENTIAL_SUMMARY_FIELDS) }
        })
      }),
    )

  // credential get
  ds.command('get')
    .description('获取 Credential 元数据（envText 请用 credential reveal）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('credential/get', { id: opts.id })
        output(result, (data) => projectCredentialDetail(data, CREDENTIAL_DETAIL_FIELDS))
      }),
    )

  // credential reveal：唯一明文入口
  ds.command('reveal')
    .description('显式查看 Credential 的 envText（唯一明文入口；不打印文件正文）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('credential/reveal', { id: opts.id })
        output(result, (data) => {
          const obj = data as Record<string, unknown>
          const files = Array.isArray(obj.files) ? (obj.files as Record<string, unknown>[]) : []
          return {
            ...pickFields(obj, ['id', 'envText', 'updatedAt']),
            files: pickList(files, ['id', 'name', 'contentEncoding']),
          }
        })
      }),
    )

  // credential use：按需把凭证物化到当前会话（目标 C 唯一物化入口）
  ds.command('use')
    .description('按需取用凭证到当前会话（落盘 env/文件并返回路径；可重复执行取最新）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await services.daemonApiCall('daemon/session/credentialUse', {
          sessionId: services.requireSessionId(),
          credentialId: opts.id,
        })
        output(result, (data) => ({
          ...(data as Record<string, unknown>),
          hint: '直接读取上面的 env 文件/文件路径；已取用且未更新时无需重复执行；凭证更新后再执行一次即可。',
        }))
      }),
    )

  // credential create
  ds.command('create')
    .description('创建 Credential；省略 --repo-id 归入当前任务，指定则为库内凭证')
    .requiredOption('--name <name>', '名称')
    .option('--repo-id <id>', '归属代码库 ID（须为当前任务所属库）', parsePositiveId)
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
          description?: string
          instructions?: string
          envText?: string
          envFile?: string
          file?: string[]
        }) => {
          const params: Record<string, unknown> = { name: opts.name }
          if (opts.repoId !== undefined) params.repoId = opts.repoId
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
          output(result, (data) => projectCredentialDetail(data, CREDENTIAL_SUMMARY_FIELDS))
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
    .option('--env-file <path>', '从文件读取环境变量文本（空文件报错，请用 --clear-env）')
    .option('--env-text <text>', '[兼容] 环境变量文本（空串报错，请用 --clear-env）')
    .option('--clear-env', '显式清空环境变量（唯一清空入口）')
    .option('--file <path>', '新增或替换文件（可重复，按规范化文件名 upsert）', collect, [])
    .option(
      '--delete-file <id>',
      '按文件 id 删除（可重复，id 可用 credential get 查看）',
      collect,
      [],
    )
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          name?: string
          description?: string
          instructions?: string
          envText?: string
          envFile?: string
          clearEnv?: boolean
          file?: string[]
          deleteFile?: string[]
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.description !== undefined) params.description = opts.description
          if (opts.instructions !== undefined) params.instructions = opts.instructions
          // 只有 --clear-env 是显式清空；空串/空文件一律报错，避免脚本变量为空时静默清空
          if (opts.clearEnv) {
            if (opts.envText !== undefined || opts.envFile !== undefined)
              throw new Error('--clear-env 不能与 --env-text/--env-file 同用')
            params.envText = null
          } else if (opts.envFile !== undefined) {
            const value = readFileSync(opts.envFile, 'utf8')
            if (value === '') throw new Error('环境变量内容为空；如需清空请使用 --clear-env')
            params.envText = value
          } else if (opts.envText !== undefined) {
            if (opts.envText === '') throw new Error('环境变量内容为空；如需清空请使用 --clear-env')
            params.envText = opts.envText
          }

          // 文件增量：--file → upsertFiles（按规范化名 upsert）；--delete-file <id> → removeFiles。
          if (opts.file && opts.file.length > 0) {
            params.upsertFiles = loadFiles(opts.file).map((f) => ({
              name: f.name,
              content: f.content,
              contentEncoding: f.contentEncoding,
            }))
          }
          if (opts.deleteFile && opts.deleteFile.length > 0) {
            params.removeFiles = opts.deleteFile.map((value) => ({ id: parsePositiveId(value) }))
          }

          if (Object.keys(params).filter((k) => k !== 'id').length === 0) {
            throw new Error('请至少指定一个要更新的字段')
          }

          const result = await serverApiCall('credential/update', params)
          output(result, (data) => projectCredentialDetail(data, CREDENTIAL_SUMMARY_FIELDS))
        },
      ),
    )

  // credential change-owner：更换归属（人->库 / 库->库）
  ds.command('change-owner')
    .description('更换凭证归属（个人 -> 代码库、或库 -> 库）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .requiredOption('--repo-id <id>', '目标代码库 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number; repoId: number }) => {
        const detail = (await serverApiCall('credential/get', { id: opts.id })) as {
          access?: Array<{ repoId: number }>
          updatedAt: number
        }
        const result = await serverApiCall('credential/save', {
          id: opts.id,
          ownerRepoId: opts.repoId,
          accessRepoIds: (detail.access ?? []).map((row) => row.repoId),
          expectedUpdatedAt: detail.updatedAt,
        })
        output(result, (data) => projectCredentialDetail(data, CREDENTIAL_SUMMARY_FIELDS))
      }),
    )

  // credential update-access：维护库内凭证的共享代码库
  ds.command('update-access')
    .description('维护库内凭证可用的代码库（加/减共享）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .option('--add-repo-id <id>', '增加共享的代码库（可重复）', collect, [])
    .option('--remove-repo-id <id>', '移除共享的代码库（可重复）', collect, [])
    .action(
      withErrorHandling(
        async (opts: { id: number; addRepoId?: string[]; removeRepoId?: string[] }) => {
          const detail = (await serverApiCall('credential/get', { id: opts.id })) as {
            scope?: string
            access?: Array<{ repoId: number; isResponsible: boolean }>
            updatedAt: number
          }
          if (detail.scope === 'personal') throw new Error('个人凭证没有共享')
          const final = new Set((detail.access ?? []).map((row) => row.repoId))
          for (const value of opts.addRepoId ?? []) final.add(parsePositiveId(value))
          for (const value of opts.removeRepoId ?? []) {
            const repoId = parsePositiveId(value)
            const row = (detail.access ?? []).find((item) => item.repoId === repoId)
            if (!row?.isResponsible) final.delete(repoId)
          }
          const result = await serverApiCall('credential/save', {
            id: opts.id,
            accessRepoIds: [...final],
            expectedUpdatedAt: detail.updatedAt,
          })
          output(result, (data) => data as Record<string, unknown>)
        },
      ),
    )
}
