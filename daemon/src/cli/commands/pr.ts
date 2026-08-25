import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

function printSnapshot(data: unknown, write: (value: string) => void): void {
  const snapshot = data as {
    title?: string
    state?: string
    head?: { label?: string }
    base?: { label?: string }
    mergeState?: string
    changeSummary?: {
      commitCount?: number
      changedFileCount?: number
      deletedFileCount?: number
      addedLineCount?: number
      deletedLineCount?: number
    }
  }
  write(`标题: ${snapshot.title ?? '-'}`)
  write(`状态: ${snapshot.state ?? '-'}`)
  write(`分支: ${snapshot.head?.label ?? '-'} → ${snapshot.base?.label ?? '-'}`)
  const summary = snapshot.changeSummary
  if (summary) {
    write(
      `变更: ${summary.commitCount ?? '-'} 提交 · ${summary.changedFileCount ?? '-'} 文件（删除 ${summary.deletedFileCount ?? '-'}） · +${summary.addedLineCount ?? '-'} / -${summary.deletedLineCount ?? '-'} 行`,
    )
  }
  write(`合并状态: ${snapshot.mergeState ?? '-'}`)
}

function printMergeResult(data: unknown, write: (value: string) => void): void {
  const result = data as {
    outcome?: string
    diagnostic?: string | null
    snapshot?: unknown
  }
  write(`结果: ${result.outcome === 'merged' ? '已合并' : '未合并'}`)
  if (result.diagnostic) write(`诊断: ${result.diagnostic}`)
  if (result.snapshot) printSnapshot(result.snapshot, write)
}

export function registerPullRequestCommands(program: Command, services: CliCommandServices): void {
  const { output, requireTaskId, serverApiCall, withErrorHandling, write } = services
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
        output(result, (data) => printSnapshot(data, write))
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
        output(result, (data) => printMergeResult(data, write))
        if ((result as { outcome?: string }).outcome !== 'merged') services.runtime.fail()
      }),
    )
    .addHelpText(
      'after',
      '\n说明：目标任务 executor 可合并非主干 PR/MR；特权任务的当前在岗 executor 可跨任务合并，权限与 Boss 相同。',
    )
}
