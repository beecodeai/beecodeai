import { describe, expect, it } from 'vitest'
import type { TaskConfig } from '@/lib/schemas/task-events.js'
import { countOpenTasksByTeam, sortTeamsByOpenTaskCount } from '@/lib/team-order.js'

function task(id: number, teamId: number, status: 'open' | 'closed'): TaskConfig {
  return { id, teamId, status } as unknown as TaskConfig
}

describe('countOpenTasksByTeam', () => {
  it('只统计未关闭任务，并按 teamId 聚合', () => {
    const counts = countOpenTasksByTeam({
      1: task(1, 10, 'open'),
      2: task(2, 10, 'closed'),
      3: task(3, 10, 'open'),
      4: task(4, 20, 'open'),
    })
    expect(counts.get(10)).toBe(2)
    expect(counts.get(20)).toBe(1)
  })
})

describe('sortTeamsByOpenTaskCount', () => {
  it('未关闭任务数降序；同数按名称、id 兜底', () => {
    const teams = [
      { id: 1, name: 'B 团队' },
      { id: 2, name: 'A 团队' },
      { id: 3, name: 'C 团队' },
      { id: 4, name: 'A 团队' },
    ]
    const counts = new Map([
      [1, 2],
      [2, 0],
      [3, 2],
      [4, 0],
    ])
    expect(sortTeamsByOpenTaskCount(teams, counts).map((team) => team.id)).toEqual([1, 3, 2, 4])
  })
})
