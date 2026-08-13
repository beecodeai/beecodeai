import type { Command } from 'commander'
import { output, requireAgentId, requireTaskId, serverApiCall, withErrorHandling } from '../shared'

function printSnapshot(data: unknown): void {
  const snapshot = data as {
    title?: string
    state?: string
    head?: { label?: string }
    base?: { label?: string }
    merge_state?: string
  }
  console.log(`标题: ${snapshot.title ?? '-'}`)
  console.log(`状态: ${snapshot.state ?? '-'}`)
  console.log(`分支: ${snapshot.head?.label ?? '-'} → ${snapshot.base?.label ?? '-'}`)
  console.log(`合并状态: ${snapshot.merge_state ?? '-'}`)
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
  const pr = program.command('pr').description('Pull Request 管理')

  pr.command('view')
    .description('查看 PR/MR 实时状态')
    .requiredOption('--url <url>', 'PR/MR URL')
    .action(
      withErrorHandling(async (opts: { url: string }) => {
        const result = await serverApiCall('pull-request/view', { url: opts.url })
        output(result, printSnapshot)
      }),
    )

  pr.command('merge')
    .description('合并 PR/MR（由当前任务权限决定）')
    .requiredOption('--url <url>', 'PR/MR URL')
    .action(
      withErrorHandling(async (opts: { url: string }) => {
        const taskId = requireTaskId()
        const result = await serverApiCall('pull-request/merge', {
          task_id: taskId,
          url: opts.url,
          author_id: requireAgentId(),
          author_type: 'agent',
          author_task_id: taskId,
        })
        output(result, printMergeResult)
        if ((result as { outcome?: string }).outcome !== 'merged') process.exitCode = 1
      }),
    )
}
