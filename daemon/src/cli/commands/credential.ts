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
 * beecodeai credential authorize --task-id <id> --id <id>
 * beecodeai credential revoke    --task-id <id> --id <id>
 *
 * 安全边界：
 * - 文件内容只从本地文件读取（--file），不经过 argv；CLI 不向终端输出文件内容
 * - update 文件操作为增量语义：--file 走 upsertFiles（按规范化名 upsert）、--delete-file 按文件 id 走 removeFiles
 * - list/create/update/get 只展示元数据；CLI 不向终端输出 envText 明文与文件正文
 */
import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import type { CliFileInput } from '../credential-files'
import { loadCredentialFile } from '../credential-files'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import {
  type CliCommandServices,
  invalidParams,
  parsePositiveId,
  parseTaskId,
} from '../runtime-services'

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
  'teamId',
  'teamName',
  'taskId',
  'taskTitle',
  'autoMaterialize',
  'taskCount',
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
  'teamId',
  'teamName',
  'taskId',
  'taskTitle',
  'autoMaterialize',
  'taskCount',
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
    .description('获取 Credential 元数据')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('credential/get', { id: opts.id })
        output(result, (data) => projectCredentialDetail(data, CREDENTIAL_DETAIL_FIELDS))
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
        // TOON 与 --json 是同一份数据的两个 view；hint 也在这份数据里，不能只在 TOON 出现。
        output({
          ...(result as Record<string, unknown>),
          hint: '直接读取上面的 env 文件/文件路径；已取用且未更新时无需重复执行；凭证更新后再执行一次即可。',
        })
      }),
    )

  // credential authorize / revoke：把凭证授权给任务（父任务 executor 可给直属子任务）
  ds.command('authorize')
    .description('把凭证授权给任务')
    .requiredOption('--task-id <id>', '目标任务 ID', parseTaskId)
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { taskId: number; id: number }) => {
        const result = await serverApiCall('task/authorizeCredential', {
          taskId: opts.taskId,
          credentialId: opts.id,
        })
        output(result)
      }),
    )
    .addHelpText(
      'after',
      '\n说明：父任务的 executor 可把本任务已声明的凭证授权给直属子任务；建议在分配子任务执行者前完成，子任务首条上下文即带上。',
    )

  ds.command('revoke')
    .description('撤回凭证在任务上的授权')
    .requiredOption('--task-id <id>', '目标任务 ID', parseTaskId)
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { taskId: number; id: number }) => {
        const result = await serverApiCall('task/revokeCredential', {
          taskId: opts.taskId,
          credentialId: opts.id,
        })
        output(result)
      }),
    )
    .addHelpText(
      'after',
      '\n说明：父任务的 executor 可撤回其给直属子任务的授权；撤回只影响该任务的声明，不删除凭证本身。',
    )

  // credential create
  ds.command('create')
    .description('创建 Credential；必须显式指定 --personal / --team-id / --task-id 之一')
    .requiredOption('--name <name>', '名称')
    .option('--personal', '归属个人（人类或特权 Agent，owner 为负责人）')
    .option('--team-id <id>', '归属团队 ID', parsePositiveId)
    .option('--task-id <id>', '归属任务临时（Agent 只能是当前任务）', parsePositiveId)
    .option('--description <desc>', '描述')
    .option('--instructions <text>', '使用说明（AI 可见）')
    .option('--env-file <path>', '从文件读取环境变量文本（.env 格式，内容不进 argv）')
    .option('--env-text <text>', '[兼容] 环境变量文本（.env 格式）')
    .option('--file <path>', '凭证文件（可重复，从文件读取，utf8/base64 自动判断）', collect, [])
    .action(
      withErrorHandling(
        async (opts: {
          name: string
          personal?: boolean
          teamId?: number
          taskId?: number
          description?: string
          instructions?: string
          envText?: string
          envFile?: string
          file?: string[]
        }) => {
          const chosen = [
            opts.personal === true,
            opts.teamId !== undefined,
            opts.taskId !== undefined,
          ].filter(Boolean).length
          if (chosen !== 1)
            throw invalidParams('必须显式指定 --personal / --team-id / --task-id 之一')
          const params: Record<string, unknown> = { name: opts.name }
          if (opts.personal) params.scope = 'personal'
          if (opts.teamId !== undefined) {
            params.scope = 'team'
            params.teamId = opts.teamId
          }
          if (opts.taskId !== undefined) {
            params.scope = 'task'
            params.taskId = opts.taskId
          }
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
    .option('--auto-materialize <value>', '团队凭证：新建任务时自动带上 true|false')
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
          autoMaterialize?: string
          file?: string[]
          deleteFile?: string[]
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.description !== undefined) params.description = opts.description
          if (opts.instructions !== undefined) params.instructions = opts.instructions
          if (opts.autoMaterialize !== undefined) {
            if (opts.autoMaterialize !== 'true' && opts.autoMaterialize !== 'false')
              throw invalidParams('--auto-materialize 只能是 true 或 false')
            params.autoMaterialize = opts.autoMaterialize === 'true'
          }
          // 只有 --clear-env 是显式清空；空串/空文件一律报错，避免脚本变量为空时静默清空
          if (opts.clearEnv) {
            if (opts.envText !== undefined || opts.envFile !== undefined)
              throw invalidParams('--clear-env 不能与 --env-text/--env-file 同用')
            params.envText = null
          } else if (opts.envFile !== undefined) {
            const value = readFileSync(opts.envFile, 'utf8')
            if (value === '') throw invalidParams('环境变量内容为空；如需清空请使用 --clear-env')
            params.envText = value
          } else if (opts.envText !== undefined) {
            if (opts.envText === '')
              throw invalidParams('环境变量内容为空；如需清空请使用 --clear-env')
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
            throw invalidParams('请至少指定一个要更新的字段')
          }

          const result = await serverApiCall('credential/update', params)
          output(result, (data) => projectCredentialDetail(data, CREDENTIAL_SUMMARY_FIELDS))
        },
      ),
    )

  // credential delete
  ds.command('delete')
    .description('删除 Credential（软删；任务中不再展示/可用）')
    .requiredOption('--id <id>', 'Credential ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('credential/delete', { id: opts.id })
        output(result, (data) => data as Record<string, unknown>)
      }),
    )
}
