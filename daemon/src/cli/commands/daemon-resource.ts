/**
 * daemon resource 子命令 — daemon 资源状态查询
 *
 * beecodeai daemon resource [--json]
 *
 * 通过 POST /api/daemon/runtime/resource 查询全局资源概览 + per-session 资源详情。
 */

import type { Command } from 'commander'
import type { CliCommandServices } from '../runtime-services'

export function registerDaemonResourceCommand(daemon: Command, services: CliCommandServices): void {
  const { daemonApiCall, output, withErrorHandling } = services
  daemon
    .command('resource')
    .description('查看 daemon 资源状态（CPU/内存/IO/PIDs/熔断）')
    .action(
      withErrorHandling(async () => {
        const result = await daemonApiCall('daemon/runtime/resource', {})
        output(result)
      }),
    )
}
