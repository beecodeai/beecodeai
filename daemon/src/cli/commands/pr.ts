import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import { output, requireTaskId, serverApiCall, withErrorHandling } from '../shared'

function printSnapshot(data: unknown): void {
  const snapshot = data as {
    title?: string
    state?: string
    head?: { label?: string }
    base?: { label?: string }
    mergeState?: string
  }
  console.log(`标题: ${snapshot.title ?? '-'}`)
  console.log(`状态: ${snapshot.state ?? '-'}`)
  console.log(`分支: ${snapshot.head?.label ?? '-'} → ${snapshot.base?.label ?? '-'}`)
  console.log(`合并状态: ${snapshot.mergeState ?? '-'}`)
}

function printMergeResult(data: unknown): void {
  const result = data as {
    outcome?: string
    diagnostic?: string | null
    snapshot?: unknown
  }
  console.log(`结果: ${result.outcome === 'merged' ? '已合并' : '未合并'}`)
  if (result.diagnostic) console.log(`诊断: ${result.diagnostic}`)
  if (result.snapshot) printSnapshot(result.snapshot)
}

export function registerPullRequestCommands(program: Command): void {
  const pr = addPublicCommand(program, 'pr')

  pr.command('view')
    .description('查看 PR/MR 实时状态')
    .requiredOption('--url <url>', 'PR/MR URL')
    .action(
      withErrorHandling(async (opts: { url: string }) => {
        const result = await serverApiCall('pullRequest/view', {
          taskId: requireTaskId(),
          url: opts.url,
        })
        output(result, printSnapshot)
      }),
    )

  pr.command('merge')
    .description('合并 PR/MR')
    .requiredOption('--url <url>', 'PR/MR URL')
    .action(
      withErrorHandling(async (opts: { url: string }) => {
        const result = await serverApiCall('pullRequest/merge', {
          taskId: requireTaskId(),
          url: opts.url,
        })
        output(result, printMergeResult)
        if ((result as { outcome?: string }).outcome !== 'merged') process.exitCode = 1
      }),
    )
    .addHelpText(
      'after',
      '\n说明：目标任务 executor 可合并非主干 PR/MR；特权任务的当前在岗 executor 可跨任务合并，权限与 Boss 相同。',
    )
}
