/** Internal Worker process roles. Guard uses its own short-lived entry. */

import { Command } from 'commander'

export function registerInternalCommands(program: Command): void {
  const internal = new Command('__internal').description('内部命令（供 wrapper 调用，不对外）')

  internal
    .command('repair-goose-history')
    .description('显式诊断或修复单个 Goose Session 的历史派生消息')
    .requiredOption('--task-id <id>')
    .requiredOption('--session-id <id>')
    .option('--apply', '写入修复；缺省只输出 dry-run 计划')
    .action(async (options: { taskId: string; sessionId: string; apply?: boolean }) => {
      const { repairGooseHistory } = await import('../../runtime/goose/history-repair')
      const report = repairGooseHistory({
        taskId: positiveInteger(options.taskId, 'task-id'),
        sessionId: positiveInteger(options.sessionId, 'session-id'),
        apply: options.apply === true,
      })
      console.log(JSON.stringify(report, null, 2))
    })

  internal
    .command('worker')
    .requiredOption('--session-id <id>')
    .requiredOption('--daemon-url <url>')
    .requiredOption('--worker-instance-id <id>')
    .action(async (options: { sessionId: string; daemonUrl: string; workerInstanceId: string }) => {
      const { runWorkerEntry } = await import('../../runtime/worker/worker-entry')
      await runWorkerEntry([
        '--session-id',
        options.sessionId,
        '--daemon-url',
        options.daemonUrl,
        '--worker-instance-id',
        options.workerInstanceId,
      ])
    })

  internal
    .command('worker-gate')
    .requiredOption('--session-id <id>')
    .requiredOption('--daemon-url <url>')
    .requiredOption('--worker-instance-id <id>')
    .argument('<command...>')
    .allowUnknownOption(true)
    .action(
      async (
        command: string[],
        options: { sessionId: string; daemonUrl: string; workerInstanceId: string },
      ) => {
        const { runWorkerGateEntry } = await import('../../runtime/worker/worker-gate-entry')
        await runWorkerGateEntry([
          '--session-id',
          options.sessionId,
          '--daemon-url',
          options.daemonUrl,
          '--worker-instance-id',
          options.workerInstanceId,
          '--',
          ...command,
        ])
      },
    )

  program.addCommand(internal, { hidden: true })
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${name} 必须是正整数`)
  return parsed
}
