//! 卸载时清理局域网共享规则（portproxy + 防火墙）。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 889–978（从类里搬成函数，逻辑逐行不变） 行，逐行搬移，未改行为。

import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'

import { parseSharingRulePorts } from './status'
import type { WindowsDaemonServiceDependencies } from './types'

export async function removeSharingRules(
  dependencies: WindowsDaemonServiceDependencies,
): Promise<void> {
  const appData = process.env.LOCALAPPDATA
  if (!appData) return
  const deployment = dependencies.deployment
  const recordPath = join(appData, 'BeeCodeAI', `sharing-${deployment}.json`)
  const choicePath = join(appData, 'BeeCodeAI', `sharing-port-${deployment}.json`)
  // 走注入的 runCommand：和 schtasks 同一套执行与测试替身，不再单独 spawn 一条路径。
  const run = async (args: string[]): Promise<{ ok: boolean; stdout: string; detail: string }> => {
    try {
      const result = await dependencies.runCommand(['netsh', ...args])
      return {
        ok: result.exitCode === 0,
        stdout: result.stdout.toString('utf8'),
        detail:
          result.exitCode === 0 ? 'ok' : `exit ${String(result.exitCode)} ${result.stderr}`.trim(),
      }
    } catch (error) {
      return {
        ok: false,
        stdout: '',
        detail: error instanceof Error ? error.message : String(error),
      }
    }
  }
  const ports = new Set<number>()
  try {
    const record = JSON.parse(await readFile(recordPath, 'utf8')) as {
      deployment?: unknown
      port?: unknown
    }
    // 文件名与内容必须是同一个代号；不一致按未知来源忽略，不按猜出来的代号删规则。
    if (record.deployment === deployment) {
      const port = Number(record.port ?? 0)
      if (Number.isInteger(port) && port > 0 && port <= 65535) ports.add(port)
    }
  } catch {
    // 侧车不在：下面按防火墙规则名找回端口。
  }
  // 规则名带部署代号和端口，是本部署唯一带名字的规则身份。
  const listing = await run(['advfirewall', 'firewall', 'show', 'rule', 'name=all'])
  if (listing.ok) {
    for (const port of parseSharingRulePorts(listing.stdout, deployment)) ports.add(port)
  } else {
    console.error(
      `[daemon uninstall] 读不到防火墙规则，无法按规则名找回端口（${listing.detail}）。`,
    )
  }
  const failures: string[] = []
  for (const port of ports) {
    const rule = await run([
      'advfirewall',
      'firewall',
      'delete',
      'rule',
      `name=BeeCodeAI-${deployment}-${port}`,
    ])
    const proxy = await run([
      'interface',
      'portproxy',
      'delete',
      'v4tov4',
      'listenaddress=0.0.0.0',
      `listenport=${port}`,
    ])
    for (const result of [rule, proxy]) {
      if (!result.ok) failures.push(result.detail)
    }
  }
  if (failures.length > 0) {
    const commands = [...ports]
      .map(
        (port) =>
          `netsh advfirewall firewall delete rule name=BeeCodeAI-${deployment}-${port} ; ` +
          `netsh interface portproxy delete v4tov4 listenaddress=0.0.0.0 listenport=${port}`,
      )
      .join(' ； ')
    console.error(
      `[daemon uninstall] 局域网共享规则没有清干净（${failures.join(', ')}）。` +
        (commands.length > 0 ? `请用管理员执行：${commands}` : ''),
    )
    return
  }
  // 清干净（或本来就没有规则）才删两个记录文件。
  await rm(recordPath, { force: true }).catch(() => undefined)
  await rm(choicePath, { force: true }).catch(() => undefined)
}
