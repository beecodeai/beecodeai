/**
 * repo 子命令组 — 项目管理
 *
 * beecodeai repo create --id <slug> --git-url <url> [--branch <branch>]
 * beecodeai repo list
 * beecodeai repo get --id <slug>
 * beecodeai repo update --id <slug> [--git-url <url>] [--branch <branch>]
 */

import type { Command } from 'commander'
import { formatDetail, formatTable, formatTimestamp } from '../formatter'
import { apiCall, output, withErrorHandling } from '../shared'

const REPO_LIST_COLUMNS = [
  { header: 'ID', key: 'id' },
  { header: 'GIT_URL', key: 'git_url', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'BRANCH', key: 'branch' },
  { header: 'SUBDIR', key: 'subdirectory', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'DESCRIPTION', key: 'description', format: (v: unknown) => (v ? String(v) : '-') },
  { header: 'UPDATED', key: 'updated_at', format: (v: unknown) => formatTimestamp(v) },
]

const REPO_DETAIL_FIELDS: [string, string][] = [
  ['id', 'ID'],
  ['git_url', 'Git URL'],
  ['branch', '分支'],
  ['subdirectory', '工作子目录'],
  ['description', '描述'],
  ['created_at', '创建时间'],
  ['updated_at', '更新时间'],
]

export function registerRepoCommands(program: Command): void {
  const repo = program.command('repo').description('项目管理')

  // repo create
  repo
    .command('create')
    .description('创建项目')
    .requiredOption('--id <slug>', '项目 ID（slug 格式）')
    .option('--git-url <url>', 'Git 仓库地址')
    .option('--branch <branch>', '默认分支', 'main')
    .option('--description <desc>', '项目描述')
    .option('--subdirectory <path>', '工作子目录（Monorepo 支持）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          gitUrl?: string
          branch?: string
          description?: string
          subdirectory?: string
        }) => {
          const params: Record<string, unknown> = {
            id: opts.id,
            branch: opts.branch,
          }
          if (opts.gitUrl) params.git_url = opts.gitUrl
          if (opts.description) params.description = opts.description
          if (opts.subdirectory !== undefined) params.subdirectory = opts.subdirectory

          const result = await apiCall('repo/create', params)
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
        const result = await apiCall('repo/list')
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
        const result = await apiCall('repo/get', { id: opts.id })
        output(result, (data) => {
          formatDetail(data as Record<string, unknown>, REPO_DETAIL_FIELDS)
        })
      }),
    )

  // repo update
  repo
    .command('update')
    .description('更新项目')
    .requiredOption('--id <slug>', '项目 ID')
    .option('--git-url <url>', 'Git 仓库地址')
    .option('--branch <branch>', '分支')
    .option('--description <desc>', '项目描述')
    .option('--subdirectory <path>', '工作子目录（Monorepo 支持）')
    .action(
      withErrorHandling(
        async (opts: {
          id: string
          gitUrl?: string
          branch?: string
          description?: string
          subdirectory?: string
        }) => {
          const params: Record<string, unknown> = { id: opts.id }
          if (opts.gitUrl) params.git_url = opts.gitUrl
          if (opts.branch) params.branch = opts.branch
          if (opts.description) params.description = opts.description
          if (opts.subdirectory !== undefined) params.subdirectory = opts.subdirectory

          const result = await apiCall('repo/update', params)
          output(result, (data) => {
            formatDetail(data as Record<string, unknown>, REPO_DETAIL_FIELDS)
          })
        },
      ),
    )
}
