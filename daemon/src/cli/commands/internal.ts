/** Internal Worker process roles. Guard uses its own short-lived entry. */

import { Command } from 'commander'

export function registerInternalCommands(program: Command): void {
  const internal = new Command('__internal').description('内部命令（供 wrapper 调用，不对外）')

  internal.command('daemon-host').action(async () => {
    const { resolveSelfInvocation } = await import('../../services/self-invocation')
    const { runDaemonHostEntry } = await import('../../runtime/daemon-host-entry')
    const root = process.env.LOCALAPPDATA ?? `${process.env.USERPROFILE}\\AppData\\Local`
    await runDaemonHostEntry(
      resolveSelfInvocation().executable,
      `${root}\\BeeCodeAI\\logs\\daemon.log`,
    )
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
