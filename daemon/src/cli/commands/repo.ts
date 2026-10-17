/**
 * repo 子命令组 — 项目管理
 *
 * beecodeai repo create --name <name> [--repo-type <type>] [--git-url <url>] [--local-path <path>]
 * beecodeai repo list
 * beecodeai repo get --id <id>
 * beecodeai repo update --id <id> [--git-url <url>] [--local-path <path>]
 */

import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import { pickFields, pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, invalidParams, parsePositiveId } from '../runtime-services'

export const REPO_SETUP_HELP = `
Repo setup（init.sh / Workdir Cache）：
  平台：Linux 与 macOS 正常支持；Windows 只拉取源码，不执行 init.sh、不尝试 Workdir Cache。
  两项可分别使用仓库文件，或用 --init-sh-file / --workdir-cache-json-file 写入 Repo 配置。
  Repo 配置会完全覆盖对应仓库文件；update 的 --clear-init-sh / --clear-workdir-cache-json 可切回文件来源。
  必须同时设置 --allow-init-script，才会执行 init.sh 和 Cache command。

init.sh：
  Repo 配置内容以登录 shell（Linux bash / macOS zsh）在 workdir 根目录执行，继承 Worker 用户登录环境但不注入 daemon 部署配置或任务身份；限时 120 秒。仅 Linux/macOS；Windows 不执行。
  建议以 set -euo pipefail 开头。保存时仅拒绝空白内容；语法与实际执行会在创建新 workdir 时验证。

Workdir Cache JSON（v1）：
  { "version": 1, "entries": [{ "id": "node", "cwd": "app", "command": "npm ci",
    "inputs": ["package.json", "package-lock.json"], "inputCommands": ["node --version"],
    "outputs": ["node_modules"] }] }
  每个 entry 必须有 id、cwd、command、inputs、outputs；inputCommands 可省略。
  cwd 相对仓库根；inputs、outputs 相对 cwd。command 和 inputCommands 都在 cwd 执行，命中后复制 outputs 到新 workdir。
  id 是安全 slug；路径不能是绝对路径、.. 或 glob；同类路径和 id 不可重复。
  inputs 文件内容和 inputCommands 的命令原文与 stdout 都参与 digest，决定 cache 是否重建；漏写会复用过期输出。
  保存时校验 JSON 和以上结构。cwd、inputs、command 与 output 是否可用只能在创建新 workdir 时验证；失败会报告 warning 并使用无 Cache 的 workdir。
  Linux 与 macOS 正常支持；Windows 不尝试。
`

const REPO_LIST_FIELDS = [
  'id',
  'name',
  'repoType',
  'gitUrl',
  'localPath',
  'branch',
  'subdirectory',
  'description',
  'ownerUserId',
  'userMemberCount',
  'agentCount',
  'updatedAt',
] as const

const REPO_MEMBER_FIELDS = ['userId', 'displayName', 'role', 'status'] as const

const REPO_AGENT_FIELDS = ['agentId', 'name', 'computerId', 'status'] as const

const REPO_DETAIL_FIELDS = [
  'id',
  'name',
  'repoType',
  'gitUrl',
  'localPath',
  'branch',
  'subdirectory',
  'description',
  'ownerUserId',
  'owner',
  'createdAt',
  'updatedAt',
] as const

/** repo create/get/update 的详情：基础字段 + 成员 + Agent 成员，嵌套成一个对象。 */
function projectRepoDetail(data: unknown): Record<string, unknown> {
  const obj = data as Record<string, unknown>
  const members = Array.isArray(obj.members) ? (obj.members as Record<string, unknown>[]) : []
  const agents = Array.isArray(obj.agents) ? (obj.agents as Record<string, unknown>[]) : []
  return {
    ...pickFields(obj, REPO_DETAIL_FIELDS),
    members: pickList(members, REPO_MEMBER_FIELDS),
    agents: pickList(agents, REPO_AGENT_FIELDS),
  }
}

export function registerRepoCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling } = services
  const repo = addPublicCommand(program, 'repo')

  // repo create
  repo
    .command('create')
    .description('创建项目')
    .addHelpText('after', REPO_SETUP_HELP)
    .requiredOption('--name <name>', '项目名称')
    .option('--repo-type <type>', '代码库类型（git | local_path | empty）', 'git')
    .option('--git-url <url>', 'Git 仓库地址')
    .option('--local-path <path>', '本地路径（仅 local_path 类型）')
    .option('--branch <branch>', '默认分支', 'main')
    .option('--description <desc>', '项目描述')
    .option('--subdirectory <path>', '工作子目录（Monorepo 支持）')
    .option(
      '--allow-init-script',
      '允许执行 Repo setup（init.sh / Workdir Cache；仅 Linux/macOS，默认关闭）',
    )
    .option('--init-sh-file <path>', '使用文件内容作为 Repo init.sh 配置')
    .option('--workdir-cache-json-file <path>', '使用文件内容作为 Repo Workdir Cache 配置')
    .action(
      withErrorHandling(
        async (opts: {
          name: string
          repoType?: string
          gitUrl?: string
          localPath?: string
          branch?: string
          description?: string
          subdirectory?: string
          allowInitScript?: boolean
          initShFile?: string
          workdirCacheJsonFile?: string
        }) => {
          const params: Record<string, unknown> = {
            name: opts.name,
            branch: opts.branch,
          }
          if (opts.repoType) params.repoType = opts.repoType
          if (opts.gitUrl) params.gitUrl = opts.gitUrl
          if (opts.localPath) params.localPath = opts.localPath
          if (opts.description) params.description = opts.description
          if (opts.subdirectory !== undefined) params.subdirectory = opts.subdirectory
          if (opts.allowInitScript !== undefined) params.allowInitScript = opts.allowInitScript
          if (opts.initShFile) params.initSh = readFileSync(opts.initShFile, 'utf8')
          if (opts.workdirCacheJsonFile)
            params.workdirCacheJson = readFileSync(opts.workdirCacheJsonFile, 'utf8')
          const result = await serverApiCall('repo/create', params)
          output(result, (data) => projectRepoDetail(data))
        },
      ),
    )

  // repo list
  repo
    .command('list')
    .description('列出项目')
    .action(
      withErrorHandling(async () => {
        const result = await serverApiCall('repo/list')
        output(result, (data) => {
          const { items } = data as { items: Record<string, unknown>[] }
          return { items: pickList(items, REPO_LIST_FIELDS) }
        })
      }),
    )

  // repo get
  repo
    .command('get')
    .description('获取项目详情')
    .requiredOption('--id <id>', '项目 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        const result = await serverApiCall('repo/get', { id: opts.id })
        output(result, (data) => projectRepoDetail(data))
      }),
    )

  // repo use：按需把引用库物化到当前会话，并返回本地路径（只读引用）
  repo
    .command('use')
    .description('按需取用代码库到当前会话（返回本地路径；只读引用，可重复执行）')
    .requiredOption('--id <id>', '项目 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { id: number }) => {
        // repo/get 是唯一的读权限门；拿到元数据后再交给本机 Daemon 物化。
        const meta = (await serverApiCall('repo/get', { id: opts.id })) as Record<string, unknown>
        const result = await services.daemonApiCall('daemon/session/repoUse', {
          sessionId: services.requireSessionId(),
          repoId: meta.id,
          name: meta.name,
          repoType: meta.repoType,
          gitUrl: meta.gitUrl,
          branch: meta.branch,
          localPath: meta.localPath,
          computerId: meta.computerId,
        })
        output(result, (data) => ({
          ...(data as Record<string, unknown>),
          hint: '直接读取上面的路径；只读引用，需修改请在对应代码库创建独立任务。',
        }))
      }),
    )

  // repo update
  repo
    .command('update')
    .description('更新项目')
    .addHelpText('after', REPO_SETUP_HELP)
    .requiredOption('--id <id>', '项目 ID', parsePositiveId)
    .option('--name <name>', '项目名称')
    .option('--git-url <url>', 'Git 仓库地址')
    .option('--local-path <path>', '本地路径（仅 local_path 类型）')
    .option('--branch <branch>', '分支')
    .option('--description <desc>', '项目描述')
    .option('--subdirectory <path>', '工作子目录（Monorepo 支持）')
    .option(
      '--allow-init-script',
      '允许执行 Repo setup（init.sh / Workdir Cache；仅 Linux/macOS，默认关闭）',
    )
    .option('--init-sh-file <path>', '使用文件内容作为 Repo init.sh 配置')
    .option('--workdir-cache-json-file <path>', '使用文件内容作为 Repo Workdir Cache 配置')
    .option('--owner-user-id <id>', '负责人用户 ID', parsePositiveId)
    .option('--clear-owner', '清空负责人')
    .option('--clear-init-sh', '切回仓库中的 .beecodeai/init.sh')
    .option('--clear-workdir-cache-json', '切回仓库中的 .beecodeai/workdir-cache.json')
    .action(
      withErrorHandling(
        async (opts: {
          id: number
          name?: string
          gitUrl?: string
          localPath?: string
          branch?: string
          description?: string
          subdirectory?: string
          allowInitScript?: boolean
          initShFile?: string
          workdirCacheJsonFile?: string
          ownerUserId?: number
          clearOwner?: boolean
          clearInitSh?: boolean
          clearWorkdirCacheJson?: boolean
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.name !== undefined) params.name = opts.name
          if (opts.gitUrl) params.gitUrl = opts.gitUrl
          if (opts.localPath) params.localPath = opts.localPath
          if (opts.branch) params.branch = opts.branch
          if (opts.description) params.description = opts.description
          if (opts.subdirectory !== undefined) params.subdirectory = opts.subdirectory
          if (opts.allowInitScript !== undefined) params.allowInitScript = opts.allowInitScript
          if (opts.ownerUserId !== undefined && opts.clearOwner)
            throw invalidParams('--owner-user-id 与 --clear-owner 不能同时使用')
          if (opts.ownerUserId !== undefined) params.ownerUserId = opts.ownerUserId
          else if (opts.clearOwner) params.ownerUserId = null
          if (opts.initShFile && opts.clearInitSh)
            throw invalidParams('--init-sh-file 与 --clear-init-sh 不能同时使用')
          if (opts.workdirCacheJsonFile && opts.clearWorkdirCacheJson)
            throw invalidParams(
              '--workdir-cache-json-file 与 --clear-workdir-cache-json 不能同时使用',
            )
          if (opts.initShFile) params.initSh = readFileSync(opts.initShFile, 'utf8')
          else if (opts.clearInitSh) params.initSh = null
          if (opts.workdirCacheJsonFile)
            params.workdirCacheJson = readFileSync(opts.workdirCacheJsonFile, 'utf8')
          else if (opts.clearWorkdirCacheJson) params.workdirCacheJson = null
          const result = await serverApiCall('repo/update', params)
          output(result, (data) => projectRepoDetail(data))
        },
      ),
    )

  const memberDetailFields = ['repoId', 'userId', 'role', 'removed'] as const
  const agentDetailFields = ['repoId', 'agentId', 'added', 'removed'] as const

  repo
    .command('add-member')
    .description('添加用户成员')
    .requiredOption('--repo-id <id>', '项目 ID', parsePositiveId)
    .requiredOption('--user-id <id>', '用户 ID', parsePositiveId)
    .option('--role <role>', '角色（maintainer | member）', 'member')
    .action(
      withErrorHandling(async (opts: { repoId: number; userId: number; role: string }) => {
        const result = await serverApiCall('repo/addMember', {
          repoId: opts.repoId,
          userId: opts.userId,
          role: opts.role,
        })
        output(result, (data) => {
          return pickFields(data as Record<string, unknown>, memberDetailFields)
        })
      }),
    )

  repo
    .command('remove-member')
    .description('移除用户成员')
    .requiredOption('--repo-id <id>', '项目 ID', parsePositiveId)
    .requiredOption('--user-id <id>', '用户 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { repoId: number; userId: number }) => {
        const result = await serverApiCall('repo/removeMember', {
          repoId: opts.repoId,
          userId: opts.userId,
        })
        output(result, (data) => {
          return pickFields(data as Record<string, unknown>, memberDetailFields)
        })
      }),
    )

  repo
    .command('add-agent')
    .description('添加 Agent 成员')
    .requiredOption('--repo-id <id>', '项目 ID', parsePositiveId)
    .requiredOption('--agent-id <id>', 'Agent ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { repoId: number; agentId: number }) => {
        const result = await serverApiCall('repo/addAgent', {
          repoId: opts.repoId,
          agentId: opts.agentId,
        })
        output(result, (data) => {
          return pickFields(data as Record<string, unknown>, agentDetailFields)
        })
      }),
    )

  repo
    .command('remove-agent')
    .description('移除 Agent 成员')
    .requiredOption('--repo-id <id>', '项目 ID', parsePositiveId)
    .requiredOption('--agent-id <id>', 'Agent ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { repoId: number; agentId: number }) => {
        const result = await serverApiCall('repo/removeAgent', {
          repoId: opts.repoId,
          agentId: opts.agentId,
        })
        output(result, (data) => {
          return pickFields(data as Record<string, unknown>, agentDetailFields)
        })
      }),
    )
}
