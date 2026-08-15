import type { Computer } from '@/lib/schemas/computers-rest'
import type { ComputerHealthEntry } from '@/services/computer-store'

export interface AggregatedComputerHealth {
  level: 'critical' | 'unavailable' | 'busy'
  text: string
  computerIds: string[]
  lastKnown: boolean
}

type Candidate = AggregatedComputerHealth & { rank: number }

export function aggregateComputerHealth(
  computers: Computer[],
  entries: Record<string, ComputerHealthEntry>,
  serverConnected: boolean,
): AggregatedComputerHealth | null {
  const candidates: Candidate[] = []

  for (const computer of computers) {
    if (computer.deletedAt !== null) continue
    const entry = entries[computer.id]
    if (!entry) continue

    if (!serverConnected) {
      if (entry.health?.level === 'critical' || entry.health?.level === 'busy') {
        candidates.push({
          level: entry.health.level,
          text: entry.health.text,
          computerIds: [computer.id],
          lastKnown: true,
          rank: entry.health.level === 'critical' ? 3 : 1,
        })
      }
      continue
    }

    if (entry.reachability === 'offline' || entry.reachability === 'error' || entry.error) {
      candidates.push({
        level: 'unavailable',
        text: entry.error ?? (entry.reachability === 'offline' ? '电脑离线' : '状态异常'),
        computerIds: [computer.id],
        lastKnown: false,
        rank: 2,
      })
      continue
    }

    if (entry.health?.level === 'critical' || entry.health?.level === 'busy') {
      candidates.push({
        level: entry.health.level,
        text: entry.health.text,
        computerIds: [computer.id],
        lastKnown: false,
        rank: entry.health.level === 'critical' ? 3 : 1,
      })
    }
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
          : first.level === 'unavailable'
            ? `${top.length} 台电脑不可用`
            : `${top.length} 台电脑紧张`,
    computerIds: top.flatMap((candidate) => candidate.computerIds),
    lastKnown: first.lastKnown,
  }
}
