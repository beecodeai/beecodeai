import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import type { CliCommandServices } from '../runtime-services'

export function registerUsageCommand(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, withErrorHandling, write } = services
  addPublicCommand(program, 'usage')
    .option('--days <days>', '统计天数（7 | 14 | 30）', '7')
    .action(
      withErrorHandling(async (opts: { days: string }) => {
        const days = Number(opts.days)
        if (![7, 14, 30].includes(days)) throw new Error('--days 必须是 7、14 或 30')
        const result = await daemonApiCall('daemon/runtime/usage', { days })
        output(result, (data) => write(JSON.stringify(data, null, 2)))
      }),
    )
}
