/** Internal Worker process roles. Guard uses its own short-lived entry. */

import { Command } from 'commander'

export function registerInternalCommands(program: Command): void {
  const internal = new Command('__internal').description('内部命令（供 wrapper 调用，不对外）')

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

  // 供 Daemon 分片调用：stdin 读会话文件清单，stdout 输出分片扫描结果。
  internal
    .command('dsh-usage-scan')
    .requiredOption('--timezone <timezone>')
    .option('--max-file-bytes <bytes>')
    .action(async (options: { timezone: string; maxFileBytes?: string }) => {
      const { runDeepSeekHarnessUsageScanCli } = await import(
        '../../services/deepseekharness-usage'
      )
      const maxFileBytes =
        options.maxFileBytes === undefined ? undefined : Number(options.maxFileBytes)
      await runDeepSeekHarnessUsageScanCli(process.stdin, process.stdout, {
        timezone: options.timezone,
        ...(maxFileBytes === undefined || !Number.isFinite(maxFileBytes) ? {} : { maxFileBytes }),
      })
    })

  program.addCommand(internal, { hidden: true })
}
