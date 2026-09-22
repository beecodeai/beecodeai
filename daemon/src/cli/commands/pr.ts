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
