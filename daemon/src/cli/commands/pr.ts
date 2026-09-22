import { readFileSync } from 'node:fs'

import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import { type CliCommandServices, parseTaskId } from '../runtime-services'

export function registerPullRequestCommands(program: Command, services: CliCommandServices): void {
  const { output, requireTaskId, serverApiCall, withErrorHandling } = services
  const pr = addPublicCommand(program, 'pr')

  pr.command('view')
    .description('查看 PR/MR 实时状态')
    .requiredOption('--url <url>', 'PR/MR URL')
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
    .description('在当前任务的工作区创建 PR/MR')
    .requiredOption('--title <title>', 'PR/MR 标题')
    .option('--body <text>', 'PR/MR 描述')
    .option('--body-file <path>', '从文件读取描述')
    .option('--base <branch>', '目标分支（默认远端默认分支）')
    .option('--head <branch>', '源分支（默认当前分支）')
    .option('--draft', '创建为草稿')
    .action(
      withErrorHandling(
        async (opts: {
          title: string
          body?: string
          bodyFile?: string
          base?: string
          head?: string
          draft?: boolean
        }) => {
          if (opts.body !== undefined && opts.bodyFile !== undefined)
            throw new Error('--body 与 --body-file 不能同时使用')
          const body = opts.bodyFile !== undefined ? readFileSync(opts.bodyFile, 'utf8') : opts.body
          const result = await serverApiCall('pullRequest/create', {
            title: opts.title,
            ...(body === undefined ? {} : { body }),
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
      '\n说明：在调用方 Session 所属任务的工作区创建 PR/MR；源分支必须已 push 到远端，不会自动 push。仅在 Agent Session 中可用。',
    )

  pr.command('merge')
    .description('合并 PR/MR')
    .requiredOption('--url <url>', 'PR/MR URL')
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
      '\n说明：目标任务 executor 可合并非主干 PR/MR；父任务的 executor 可用 --task-id 指定直属子任务并合并其非主干 PR/MR（主干仍拒绝）；特权任务的当前在岗 executor 可跨任务合并，权限与 Boss 相同。',
    )
}
