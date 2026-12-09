//! 本地状态投影与共享规则名解析。
//!
//! 来源：拆分前的 `daemon-service-windows.ts` 第 20–44、63–76 行，逐行搬移，未改行为。

import type { WindowsLocalStatus } from './types'

export function windowsDaemonReadyForInstall(body: { status?: string }): boolean {
  return body.status === 'ok'
}

/**
 * 从 `netsh advfirewall firewall show rule name=all` 的输出里找回本部署的共享端口。
 *
 * 规则名 `BeeCodeAI-<部署>-<端口>` 是我们写的 ASCII，不受系统语言影响；
 * 旧版本留在 9630 上的规则也能找出来，卸载时一并清掉。
 */
export function parseSharingRulePorts(text: string, deployment: string): number[] {
  const prefix = `BeeCodeAI-${deployment}-`
  const ports = new Set<number>()
  let index = text.indexOf(prefix)
  while (index >= 0) {
    const match = /^(\d{1,5})/.exec(text.slice(index + prefix.length))
    if (match) {
      const port = Number(match[1])
      if (port > 0 && port <= 65535) ports.add(port)
    }
    index = text.indexOf(prefix, index + prefix.length)
  }
  return [...ports].sort((left, right) => left - right)
}
export const EMPTY_LOCAL_STATUS: WindowsLocalStatus = {
  body: null,
  port: null,
  portError: null,
  httpError: null,
  httpStatus: null,
}

export function registerStateFrom(body: Record<string, unknown> | null): string | null {
  const register = (body?.computerControl as { register?: { state?: string } } | undefined)
    ?.register
  return register?.state ?? null
}
