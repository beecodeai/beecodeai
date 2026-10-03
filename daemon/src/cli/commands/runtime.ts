/**
 * runtime 子命令组 — Runtime 管理
 *
 * beecodeai runtime list
 * beecodeai runtime options --runtime-type <type>
 */

import type { Command } from 'commander'
import { addPublicCommand } from '../public-command-metadata'
import {
  type CliCommandServices,
  parseRuntimeType,
  runtimeTypeOptionHelp,
} from '../runtime-services'

export function registerRuntimeCommands(program: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, withErrorHandling } = services
  const rt = addPublicCommand(program, 'runtime')

  // runtime list — 本机可用 Runtime（直接取本地 Daemon）
  rt.command('list')
    .description('列出本机 Runtime 及可用状态')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/runtime/runtimeInfo')
        output(result)
      }),
    )

  // runtime options — 某 Runtime 的模型与工具配置候选
  rt.command('options')
    .description('列出 Runtime 的模型与工具配置候选')
    .requiredOption('--runtime-type <type>', runtimeTypeOptionHelp(), parseRuntimeType)
    .action(
      withErrorHandling(async (opts: { runtimeType: string }) => {
        const result = await daemonApiCall('daemon/agent/modelOptions', {
          runtimeType: opts.runtimeType,
        })
        output(result)
      }),
    )
}
