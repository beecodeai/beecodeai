import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import { pickList } from '../formatter'
import { addPublicCommand } from '../public-command-metadata'
import {
  type CliCommandServices,
  invalidParams,
  parsePositiveId,
  parseTaskId,
} from '../runtime-services'

/** pr list 行字段：CLI 消费的稳定投影，时间戳由 encodeOutput 统一归一。 */
const PR_LIST_FIELDS = [
  'number',
  'title',
  'state',
  'isDraft',
  'author',
  'headLabel',
  'baseLabel',
  'updatedAt',
  'canonicalUrl',
] as const

const DEFAULT_PR_LIST_LIMIT = 30
const MAX_PR_LIST_LIMIT = 100

function parsePrListLimit(value: string): number {
  const limit = Number(value)
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PR_LIST_LIMIT) {
    throw invalidParams(`limit 必须是 1..${MAX_PR_LIST_LIMIT} 的整数`)
  }
  return limit
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

function projectPullRequestList(data: unknown): Record<string, unknown> {
  const response = data as { items: Record<string, unknown>[]; hasMore?: boolean }
  return {
    ...(response.hasMore === undefined ? {} : { hasMore: response.hasMore }),
    items: pickList(response.items, PR_LIST_FIELDS),
  }
}

export function registerPullRequestCommands(program: Command, services: CliCommandServices): void {
  const { output, requireTaskId, serverApiCall, withErrorHandling } = services
  const pr = addPublicCommand(program, 'pr')

  pr.command('view')
    .description('查看变更实时状态')
    .requiredOption('--url <url>', '变更 URL')
    .option('--task-id <id>', '目标任务 ID（默认当前任务）', parseTaskId)
    .action(
      withErrorHandling(async (opts: { url: string; taskId?: number }) => {
        const result = await serverApiCall('pullRequest/view', {
          taskId: opts.taskId ?? requireTaskId(),
          url: opts.url,
        })
        output(result)
      }),
    )

  pr.command('create')
    .description('在当前任务的工作区或指定代码库创建变更')
    .requiredOption('--title <title>', '变更标题')
    .option('--body <text>', '变更描述')
    .option('--body-file <path>', '从文件读取描述')
    .option('--repo-id <id>', '在指定代码库创建变更（默认当前任务代码库）', parsePositiveId)
    .option('--base <branch>', '目标分支（默认远端默认分支；指定 --repo-id 时取该代码库的分支）')
    .option('--head <branch>', '源分支（默认当前分支；指定 --repo-id 时必填）')
    .option('--draft', '创建为草稿')
    .action(
      withErrorHandling(
        async (opts: {
          title: string
          body?: string
          bodyFile?: string
          repoId?: number
          base?: string
          head?: string
          draft?: boolean
        }) => {
          if (opts.body !== undefined && opts.bodyFile !== undefined)
            throw invalidParams('--body 与 --body-file 不能同时使用')
          if (opts.repoId !== undefined && opts.head === undefined)
            throw invalidParams('指定 --repo-id 时必须用 --head 指定源分支')
          const body = opts.bodyFile !== undefined ? readFileSync(opts.bodyFile, 'utf8') : opts.body
          const result = await serverApiCall('pullRequest/create', {
            title: opts.title,
            ...(body === undefined ? {} : { body }),
            ...(opts.repoId === undefined ? {} : { repoId: opts.repoId }),
            ...(opts.base === undefined ? {} : { base: opts.base }),
            ...(opts.head === undefined ? {} : { head: opts.head }),
            draft: Boolean(opts.draft),
          })
          output(result)
        },
      ),
    )
    .addHelpText(
      'after',
      '\n说明：默认在调用方 Session 所属任务的工作区创建变更；指定 --repo-id 时在对应代码库创建变更（需用 --head 指定源分支，--base 默认取该代码库的分支）。源分支必须已 push 到远端，不会自动 push。仅在 Agent Session 中可用。',
    )

  pr.command('close')
    .description('关闭变更（不合并）')
    .requiredOption('--url <url>', '变更 URL')
    .option('--task-id <id>', '目标任务 ID（默认当前任务）', parseTaskId)
    .action(
      withErrorHandling(async (opts: { url: string; taskId?: number }) => {
        const result = await serverApiCall('pullRequest/close', {
          taskId: opts.taskId ?? requireTaskId(),
          url: opts.url,
        })
        output(result)
        if ((result as { state?: string }).state !== 'closed') services.runtime.fail()
      }),
    )
    .addHelpText(
      'after',
      '\n说明：只关闭变更，不删除源分支；已关闭的变更重复执行按成功返回；已合并的变更不能关闭。',
    )

  pr.command('update')
    .description('更新变更标题或描述')
    .requiredOption('--url <url>', '变更 URL')
    .option('--title <title>', '新标题')
    .option('--body <text>', '新描述')
    .option('--body-file <path>', '从文件读取描述')
    .option('--task-id <id>', '目标任务 ID（默认当前任务）', parseTaskId)
    .action(
      withErrorHandling(
        async (opts: {
          url: string
          title?: string
          body?: string
          bodyFile?: string
          taskId?: number
        }) => {
          if (opts.body !== undefined && opts.bodyFile !== undefined)
            throw invalidParams('--body 与 --body-file 不能同时使用')
          if (opts.title === undefined && opts.body === undefined && opts.bodyFile === undefined)
            throw invalidParams('至少指定 --title、--body 或 --body-file 中的一项')
          const body = opts.bodyFile !== undefined ? readFileSync(opts.bodyFile, 'utf8') : opts.body
          const result = await serverApiCall('pullRequest/update', {
            taskId: opts.taskId ?? requireTaskId(),
            url: opts.url,
            ...(opts.title === undefined ? {} : { title: opts.title }),
            ...(body === undefined ? {} : { body }),
          })
          output(result)
        },
      ),
    )
    .addHelpText(
      'after',
      '\n说明：至少指定 --title、--body 或 --body-file 中的一项；--body "" 清空描述；更新后会回读校验，回读不到或与请求不一致时命令失败。',
    )

  pr.command('list')
    .description('列出当前任务所属代码库的变更（仓库维度）')
    .option('--repo <owner/repo>', '覆盖代码库路径（同一 host，默认当前任务代码库）')
    .option('--state <state>', '状态过滤: open|closed|merged|all（默认 open）', 'open')
    .option('--author <user>', '按作者过滤')
    .option('--base <branch>', '按目标分支过滤')
    .option('--label <label>', '按标签过滤（可重复，多标签为 AND）', collect, [])
    .option('--created-after <date>', '创建时间大于等于（ISO 8601）')
    .option('--created-before <date>', '创建时间小于等于（ISO 8601）')
    .option('--updated-after <date>', '更新时间大于等于（ISO 8601）')
    .option('--updated-before <date>', '更新时间小于等于（ISO 8601）')
    .option(
      '--limit <n>',
      `返回上限，默认 ${DEFAULT_PR_LIST_LIMIT}，最大 ${MAX_PR_LIST_LIMIT}`,
      parsePrListLimit,
    )
    .action(
      withErrorHandling(
        async (opts: {
          repo?: string
          state: string
          author?: string
          base?: string
          label: string[]
          createdAfter?: string
          createdBefore?: string
          updatedAfter?: string
          updatedBefore?: string
          limit?: number
        }) => {
          const params: Record<string, unknown> = {
            state: opts.state,
            limit: opts.limit ?? DEFAULT_PR_LIST_LIMIT,
          }
          if (opts.repo !== undefined) params.repo = opts.repo
          if (opts.author !== undefined) params.author = opts.author
          if (opts.base !== undefined) params.base = opts.base
          if (opts.label.length > 0) params.labels = opts.label
          if (opts.createdAfter !== undefined) params.createdAfter = opts.createdAfter
          if (opts.createdBefore !== undefined) params.createdBefore = opts.createdBefore
          if (opts.updatedAfter !== undefined) params.updatedAfter = opts.updatedAfter
          if (opts.updatedBefore !== undefined) params.updatedBefore = opts.updatedBefore
          const result = await serverApiCall('pullRequest/list', params)
          output(result, projectPullRequestList)
        },
      ),
    )
    .addHelpText(
      'after',
      '\n说明：列出调用方 Session 所属任务代码库在平台上的变更；仅 Agent Session 可用。平台不支持的过滤会一次性明确报错，不会静默忽略。',
    )

  pr.command('merge')
    .description('合并变更')
    .requiredOption('--url <url>', '变更 URL')
    .option('--task-id <id>', '目标任务 ID（默认当前任务）', parseTaskId)
    .action(
      withErrorHandling(async (opts: { url: string; taskId?: number }) => {
        const result = await serverApiCall('pullRequest/merge', {
          taskId: opts.taskId ?? requireTaskId(),
          url: opts.url,
        })
        output(result)
        if ((result as { outcome?: string }).outcome !== 'merged') services.runtime.fail()
      }),
    )
    .addHelpText(
      'after',
      '\n说明：目标任务 executor 可合并非主干变更；父任务的 executor 可用 --task-id 指定直属子任务并合并其非主干变更（主干仍拒绝）；特权任务的当前在岗 executor 可跨任务合并，权限与负责人相同。',
    )
}
