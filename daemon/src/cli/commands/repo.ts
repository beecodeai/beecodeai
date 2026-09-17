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
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parsePositiveId } from '../runtime-services'

export const REPO_SETUP_HELP = `
Repo setup（init.sh / Workdir Cache）：
  两项可分别使用仓库文件，或用 --init-sh-file / --workdir-cache-json-file 写入 Repo 配置。
  Repo 配置会完全覆盖对应仓库文件；update 的 --clear-init-sh / --clear-workdir-cache-json 可切回文件来源。
  必须同时设置 --allow-init-script，才会执行 init.sh 和 Cache command。

init.sh：
  Repo 配置内容以 Bash 在 workdir 根目录执行，继承 Worker 用户登录环境但不注入 daemon 部署配置或任务身份；限时 120 秒。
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
`

const REPO_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'NAME', key: 'name' },
  { header: 'TYPE', key: 'repoType' },
  { header: 'GIT_URL', key: 'gitUrl', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'LOCAL_PATH', key: 'localPath', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'BRANCH', key: 'branch' },
  { header: 'SUBDIR', key: 'subdirectory', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'DESCRIPTION', key: 'description', format: (v: unknown) => (v ? String(v) : '-') },
  {
    header: 'OWNER',
    key: 'ownerUserId',
    format: (v: unknown) => (v === null || v === undefined ? '-' : String(v)),
  },
  {
    header: 'MEMBERS',
    key: 'humanMemberCount',
    format: (v: unknown) => (v === undefined ? '-' : String(v)),
  },
  {
    header: 'AGENTS',
    key: 'agentCount',
    format: (v: unknown) => (v === undefined ? '-' : String(v)),
  },
  { header: 'UPDATED', key: 'updatedAt', format: (v: unknown) => formatTimestamp(v) },
]

const REPO_MEMBER_COLUMNS = [
  { header: 'USER_ID', key: 'userId' },
  { header: 'NAME', key: 'displayName' },
  { header: 'ROLE', key: 'role' },
  { header: 'STATUS', key: 'status' },
]

const REPO_AGENT_COLUMNS = [
  { header: 'AGENT_ID', key: 'agentId' },
  { header: 'NAME', key: 'name', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'COMPUTER_ID', key: 'computerId', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'STATUS', key: 'status' },
]

const REPO_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['name', '名称'],
  ['repoType', '类型'],
  ['gitUrl', 'Git URL'],
  ['localPath', '本地路径'],
  ['branch', '分支'],
  ['subdirectory', '工作子目录'],
  ['description', '描述'],
  ['createdAt', '创建时间'],
  ['updatedAt', '更新时间'],
]

function repoOwnerLabel(owner: unknown): string {
  if (!owner || typeof owner !== 'object') return '-'
  const value = owner as Record<string, unknown>
  const name =
    value.displayName === null || value.displayName === undefined
      ? `用户 ${String(value.userId)}`
      : String(value.displayName)
  const status =
    value.status === null || value.status === undefined ? '' : `（${String(value.status)}）`
  return `${name}（ID: ${String(value.userId)}）${status}`
}

/** repo create/get/update 的详情：基础字段 + 负责人 + 成员 + Agent 成员。 */
function renderRepoDetail(data: unknown, write: (value: string) => void): void {
  const obj = data as Record<string, unknown>
  formatDetail(obj, REPO_DETAIL_FIELDS, write)
  write(`负责人${' '.repeat(6)}${repoOwnerLabel(obj.owner)}`)
  const members = Array.isArray(obj.members) ? (obj.members as Record<string, unknown>[]) : []
  write('成员:')
  formatTable(members, REPO_MEMBER_COLUMNS, write)
  const agents = Array.isArray(obj.agents) ? (obj.agents as Record<string, unknown>[]) : []
  write('Agent:')
  formatTable(agents, REPO_AGENT_COLUMNS, write)
}

export function registerRepoCommands(program: Command, services: CliCommandServices): void {
  const { output, serverApiCall, withErrorHandling, write } = services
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
    .option('--allow-init-script', '允许执行 .beecodeai/init.sh 初始化脚本（默认关闭）')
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
          output(result, (data) => {
            renderRepoDetail(data, write)
          })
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
          formatTable(items, REPO_LIST_COLUMNS, write)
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
        output(result, (data) => {
          renderRepoDetail(data, write)
        })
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
    .option('--allow-init-script', '允许执行 .beecodeai/init.sh 初始化脚本（默认关闭）')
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
            throw new Error('--owner-user-id 与 --clear-owner 不能同时使用')
          if (opts.ownerUserId !== undefined) params.ownerUserId = opts.ownerUserId
          else if (opts.clearOwner) params.ownerUserId = null
          if (opts.initShFile && opts.clearInitSh)
            throw new Error('--init-sh-file 与 --clear-init-sh 不能同时使用')
          if (opts.workdirCacheJsonFile && opts.clearWorkdirCacheJson)
            throw new Error('--workdir-cache-json-file 与 --clear-workdir-cache-json 不能同时使用')
          if (opts.initShFile) params.initSh = readFileSync(opts.initShFile, 'utf8')
          else if (opts.clearInitSh) params.initSh = null
          if (opts.workdirCacheJsonFile)
            params.workdirCacheJson = readFileSync(opts.workdirCacheJsonFile, 'utf8')
          else if (opts.clearWorkdirCacheJson) params.workdirCacheJson = null
          const result = await serverApiCall('repo/update', params)
          output(result, (data) => {
            renderRepoDetail(data, write)
          })
        },
      ),
    )

  const memberDetailFields: [string, string][] = [
    ['repoId', '项目'],
    ['userId', '用户'],
    ['role', '角色'],
    ['removed', '已移除'],
  ]
  const agentDetailFields: [string, string][] = [
    ['repoId', '项目'],
    ['agentId', 'Agent'],
    ['added', '已添加'],
    ['removed', '已移除'],
  ]

  repo
    .command('add-member')
    .description('添加 Human 成员')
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
          formatDetail(data as Record<string, unknown>, memberDetailFields, write)
        })
      }),
    )

  repo
    .command('remove-member')
    .description('移除 Human 成员')
    .requiredOption('--repo-id <id>', '项目 ID', parsePositiveId)
    .requiredOption('--user-id <id>', '用户 ID', parsePositiveId)
    .action(
      withErrorHandling(async (opts: { repoId: number; userId: number }) => {
        const result = await serverApiCall('repo/removeMember', {
          repoId: opts.repoId,
          userId: opts.userId,
        })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, memberDetailFields, write)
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
          formatDetail(data as Record<string, unknown>, agentDetailFields, write)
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
          formatDetail(data as Record<string, unknown>, agentDetailFields, write)
        })
      }),
    )
}
