import type { Computer } from '@/lib/schemas/computers-api'
import type { HealthIssueKey } from '@/pages/computers/resource-format'
import type { ComputerHealthEntry } from '@/services/computer-store'

/** 首页只提示用户难感知的严重隐患：存储容量 / CPU 严重高温 / 整机内存严重占用 */
export const HOME_ALERT_ISSUE_KEYS: ReadonlySet<HealthIssueKey> = new Set([
  'disk-tight',
  'disk-full',
  'btrfs-metadata',
  'disk-unreadable',
  'host-memory-high',
  'cpu-overheat-critical',
])

export interface AggregatedComputerHealth {
  level: 'critical' | 'busy'
  text: string
  computerIds: number[]
}

type Candidate = AggregatedComputerHealth & { rank: number }

/**
 * 汇总首页三角告警：只提示在线且命中 HOME_ALERT_ISSUE_KEYS 的电脑。
 *
 * 在线以服务端可达性（computers[].reachability）为准：电脑一旦离线，即使健康条目还留着
 * 上一次「磁盘不足」的快照也不提示，不用等下一次健康刷新把它改判成离线。
 *
 * 离线 / 探测失败 / 服务器断开都不再产生三角；轻微档（磁盘紧张之外）不提示。
 */
export function aggregateComputerHealth(
  computers: Computer[],
  entries: Record<number, ComputerHealthEntry>,
  serverConnected: boolean,
): AggregatedComputerHealth | null {
  if (!serverConnected) return null

  const candidates: Candidate[] = []
  for (const computer of computers) {
    if (computer.deletedAt !== null) continue
    if (computer.reachability !== 'online') continue
    const entry = entries[computer.id]
    if (!entry) continue
    if (entry.reachability === 'offline' || entry.reachability === 'error' || entry.error) continue
    const health = entry.health
    if (!health) continue
    if (!health.issueKeys.some((key) => HOME_ALERT_ISSUE_KEYS.has(key))) continue

    // 严重度沿用 deriveHealth.level，保证与资源页横幅档位一致
    const level = health.level === 'critical' ? 'critical' : 'busy'
    candidates.push({
      level,
      text: health.text,
      computerIds: [computer.id],
      rank: level === 'critical' ? 3 : 1,
    })
  }

  const highest = Math.max(0, ...candidates.map((candidate) => candidate.rank))
  const top = candidates.filter((candidate) => candidate.rank === highest)
  if (top.length === 0) return null

  const first = top[0]
  return {
    level: first.level,
    text:
      top.length === 1
        ? first.text
        : first.level === 'critical'
          ? `${top.length} 台电脑严重`
          : `${top.length} 台电脑紧张`,
    computerIds: top.flatMap((candidate) => candidate.computerIds),
  }
}
