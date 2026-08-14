/**
 * repo 子命令组 — 项目管理
 *
 * beecodeai repo create --id <slug> [--repo-type <type>] [--git-url <url>] [--local-path <path>] [--credential-ids <ids>]
 * beecodeai repo list
 * beecodeai repo get --id <slug>
 * beecodeai repo update --id <slug> [--repo-type <type>] [--git-url <url>] [--local-path <path>] [--credential-ids <ids>]
 * beecodeai repo delete --id <slug>
 */

import { readFileSync } from 'node:fs'
import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { output, serverApiCall, withErrorHandling } from '../shared'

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
  { header: 'TYPE', key: 'repoType' },
  { header: 'GIT_URL', key: 'gitUrl', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'LOCAL_PATH', key: 'local_path', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'BRANCH', key: 'branch' },
  { header: 'SUBDIR', key: 'subdirectory', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'DESCRIPTION', key: 'description', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'UPDATED', key: 'updatedAt', format: (v: unknown) => formatTimestamp(v) },
]

const REPO_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['repoType', '类型'],
  ['gitUrl', 'Git URL'],
  ['local_path', '本地路径'],
  ['branch', '分支'],
  ['subdirectory', '工作子目录'],
  ['description', '描述'],
  ['createdAt', '创建时间'],
  ['updatedAt', '更新时间'],
]

export function registerRepoCommands(program: Command): void {
  const repo = program.command('repo').description('项目管理')

  // repo create
  repo
    .command('create')
    .description('创建项目')
    .addHelpText('after', REPO_SETUP_HELP)
    .requiredOption('--id <slug>', '项目 ID（slug 格式）')
    .option('--repo-type <type>', '代码库类型（git | localPath）', 'git')
    .option('--git-url <url>', 'Git 仓库地址')
    .option('--local-path <path>', '固定本地路径（仅 localPath 类型）')
    .option('--branch <branch>', '默认分支', 'main')
    .option('--description <desc>', '项目描述')
    .option('--subdirectory <path>', '工作子目录（Monorepo 支持）')
    .option('--allow-init-script', '允许执行 .beecodeai/init.sh 初始化脚本（默认关闭）')
    .option('--init-sh-file <path>', '使用文件内容作为 Repo init.sh 配置')
    .option('--workdir-cache-json-file <path>', '使用文件内容作为 Repo Workdir Cache 配置')
    .option('--credential-ids <ids>', '关联 Credential ID（逗号分隔）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          repoType?: string
          gitUrl?: string
          localPath?: string
          branch?: string
          description?: string
          subdirectory?: string
          allowInitScript?: boolean
          initShFile?: string
          workdirCacheJsonFile?: string
          credentialIds?: string
        }) => {
          const params: Record<string, unknown> = {
            id: opts.id,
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
          if (opts.credentialIds) {
            params.credentialIds = opts.credentialIds
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          }

          const result = await serverApiCall('repo/create', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, REPO_DETAIL_FIELDS)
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
          formatTable(data as Record<string, unknown>[], REPO_LIST_COLUMNS)
        })
      }),
    )

  // repo get
  repo
    .command('get')
    .description('获取项目详情')
    .requiredOption('--id <slug>', '项目 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('repo/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, REPO_DETAIL_FIELDS)
        })
      }),
    )

  // repo update
  repo
    .command('update')
    .description('更新项目')
    .addHelpText('after', REPO_SETUP_HELP)
    .requiredOption('--id <slug>', '项目 ID')
    .option('--repo-type <type>', '代码库类型（git | localPath）')
    .option('--git-url <url>', 'Git 仓库地址')
    .option('--local-path <path>', '固定本地路径（仅 localPath 类型）')
    .option('--branch <branch>', '分支')
    .option('--description <desc>', '项目描述')
    .option('--subdirectory <path>', '工作子目录（Monorepo 支持）')
    .option('--allow-init-script', '允许执行 .beecodeai/init.sh 初始化脚本（默认关闭）')
    .option('--init-sh-file <path>', '使用文件内容作为 Repo init.sh 配置')
    .option('--workdir-cache-json-file <path>', '使用文件内容作为 Repo Workdir Cache 配置')
    .option('--clear-init-sh', '切回仓库中的 .beecodeai/init.sh')
    .option('--clear-workdir-cache-json', '切回仓库中的 .beecodeai/workdir-cache.json')
    .option('--credential-ids <ids>', '关联 Credential ID（逗号分隔）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          repoType?: string
          gitUrl?: string
          localPath?: string
          branch?: string
          description?: string
          subdirectory?: string
          allowInitScript?: boolean
          initShFile?: string
          workdirCacheJsonFile?: string
          clearInitSh?: boolean
          clearWorkdirCacheJson?: boolean
          credentialIds?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.repoType) params.repoType = opts.repoType
          if (opts.gitUrl) params.gitUrl = opts.gitUrl
          if (opts.localPath) params.localPath = opts.localPath
          if (opts.branch) params.branch = opts.branch
          if (opts.description) params.description = opts.description
          if (opts.subdirectory !== undefined) params.subdirectory = opts.subdirectory
          if (opts.allowInitScript !== undefined) params.allowInitScript = opts.allowInitScript
          if (opts.initShFile && opts.clearInitSh)
            throw new Error('--init-sh-file 与 --clear-init-sh 不能同时使用')
          if (opts.workdirCacheJsonFile && opts.clearWorkdirCacheJson)
            throw new Error('--workdir-cache-json-file 与 --clear-workdir-cache-json 不能同时使用')
          if (opts.initShFile) params.initSh = readFileSync(opts.initShFile, 'utf8')
          else if (opts.clearInitSh) params.initSh = null
          if (opts.workdirCacheJsonFile)
            params.workdirCacheJson = readFileSync(opts.workdirCacheJsonFile, 'utf8')
          else if (opts.clearWorkdirCacheJson) params.workdirCacheJson = null
          if (opts.credentialIds) {
            params.credentialIds = opts.credentialIds
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          }

          const result = await serverApiCall('repo/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, REPO_DETAIL_FIELDS)
          })
        },
      ),
    )

  repo
    .command('delete')
    .description('删除项目')
    .requiredOption('--id <slug>', '项目 ID')
    .action(
      withErrorHandling(async (opts: { id: string }) => {
        const result = await serverApiCall('repo/delete', { id: opts.id })
        output(result, () => console.log(`项目 ${opts.id} 已删除`))
      }),
    )
}
