import type { Command } from 'commander'
import { daemonApiCall, output, withErrorHandling } from '../shared'

export function registerUsageCommand(program: Command): void {
  program
    .command('usage')
    .description('生成本机 Runtime 用量报告')
    .option('--days <days>', '统计天数（7 | 14 | 30）', '7')
    .action(
      withErrorHandling(async (opts: { days: string }) => {
        const days = Number(opts.days)
        if (![7, 14, 30].includes(days)) throw new Error('--days 必须是 7、14 或 30')
        const result = await daemonApiCall('daemon/runtime/usage', { days })
        output(result, (data) => console.log(JSON.stringify(data, null, 2)))
      }),
    )
}
