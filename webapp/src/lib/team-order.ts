/**
 * 团队排序：未关闭任务数降序 → 名称 → id。
 *
 * 计数来自本地完整任务表（`taskById`），与首页团队抽屉同一口径；不依赖服务端
 * `team/list.openTaskCount` 快照，避免任务增删后数字与顺序两套来源。
 */
import type { TaskConfig } from '@/lib/schemas/task-events.js'

const teamNameCollator = new Intl.Collator(undefined, { sensitivity: 'base' })

export function countOpenTasksByTeam(tasks: Record<number, TaskConfig>): Map<number, number> {
  const counts = new Map<number, number>()
  if (!tasks) return counts
  for (const task of Object.values(tasks)) {
    if (task.status !== 'open') continue
    counts.set(task.teamId, (counts.get(task.teamId) ?? 0) + 1)
  }
  return counts
}

export function sortTeamsByOpenTaskCount<T extends { id: number; name: string }>(
  teams: T[],
  counts: Map<number, number>,
): T[] {
  return [...teams].sort((a, b) => {
    const diff = (counts.get(b.id) ?? 0) - (counts.get(a.id) ?? 0)
    return diff || teamNameCollator.compare(a.name, b.name) || a.id - b.id
  })
}
