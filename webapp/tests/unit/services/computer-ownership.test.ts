import { describe, expect, it, vi } from 'vitest'
import type { Computer } from '@/lib/schemas/computers-api'
import {
  filterMyComputers,
  getComputerLabel,
  getComputerOwnedAgentLabel,
  getKnownComputerReachability,
  groupAgentsByComputer,
  pickDefaultComputer,
  sortAgentsByOrderAndName,
} from '@/services/computer-ownership'

const computers = [
  {
    id: 1,
    name: 'Alpha',
    reachability: 'online' as const,
    lastSeenAt: 1,
    deletedAt: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 2,
    name: 'Beta',
    reachability: 'offline' as const,
    lastSeenAt: 1,
    deletedAt: 2,
    createdAt: 1,
    updatedAt: 2,
  },
]

const agents = [
  { id: 11, name: 'Zeta', computerId: 1, order: null },
  { id: 12, name: 'Alpha agent', computerId: 1, order: 1 },
  { id: 13, name: 'Orphan', computerId: 99, order: null },
]

describe('Computer ownership labels', () => {
  it('preserves normal, deleted, and unknown Computer identities', () => {
    expect(getComputerLabel(1, computers)).toBe('Alpha')
    expect(getComputerLabel(2, computers)).toBe('Beta（已删除）')
    expect(getComputerLabel(99, computers)).toBe('未知 Computer')
    expect(getComputerOwnedAgentLabel(agents[0], computers)).toBe('Alpha / Zeta')
  })

  it('groups deterministically by Computer and Agent order', () => {
    const localeCompare = vi.spyOn(String.prototype, 'localeCompare')

    expect(
      groupAgentsByComputer(agents, computers).map((group) => [
        group.label,
        group.agents.map((a) => a.id),
      ]),
    ).toEqual([
      ['Alpha', [12, 11]],
      ['未知 Computer', [13]],
    ])
    expect(localeCompare).toHaveBeenCalledWith('Alpha', 'en-US')
  })

  it('sorts Agents globally by order then name without using Computer or time', () => {
    const input = [
      { id: 21, name: '同名', computerId: 9, order: 2, updatedAt: 900 },
      { id: 22, name: '乙', computerId: 1, order: null, updatedAt: 100 },
      { id: 23, name: '甲', computerId: 8, order: 2, updatedAt: 800 },
      { id: 24, name: '同名', computerId: 2, order: 2, updatedAt: 200 },
      { id: 25, name: '丙', computerId: 7, order: 1, updatedAt: 700 },
    ]

    expect(sortAgentsByOrderAndName(input).map((agent) => agent.id)).toEqual([25, 23, 21, 24, 22])
    expect(input.map((agent) => agent.id)).toEqual([21, 22, 23, 24, 25])
  })

  it('uses the central reachability fact and preserves deletion evidence', () => {
    expect(getKnownComputerReachability(1, computers)).toBe('online')
    expect(getKnownComputerReachability(2, computers)).toBe('deleted')
    expect(getKnownComputerReachability(99, computers)).toBe('unknown')
    expect(getKnownComputerReachability(99, computers, 'computer_deleted')).toBe('deleted')
  })
})

function ownedComputer(id: number, overrides: Partial<Computer> = {}): Computer {
  return {
    id,
    name: `Computer ${id}`,
    reachability: 'unknown',
    lastSeenAt: null,
    ownerUserId: null,
    ownerDisplayName: null,
    deletedAt: null,
    createdAt: 1,
    updatedAt: 1,
    daemonInstalledBuildId: null,
    daemonSyncStatus: null,
    daemonLatestBuildId: null,
    ...overrides,
  }
}

describe('个人电脑集合', () => {
  it('只保留名下未软删的电脑，绝不把无主或他人机器算作「我的」', () => {
    const list = [
      ownedComputer(1, { ownerUserId: 7, lastSeenAt: 100 }),
      ownedComputer(2, { ownerUserId: 7, lastSeenAt: 200 }),
      ownedComputer(3, { ownerUserId: 8, lastSeenAt: 999 }),
      ownedComputer(4, { ownerUserId: null, lastSeenAt: 999 }),
      ownedComputer(5, { ownerUserId: 7, deletedAt: 5, lastSeenAt: 999 }),
    ]

    expect(filterMyComputers(list, 7).map((computer) => computer.id)).toEqual([1, 2])
    expect(filterMyComputers(list, 8).map((computer) => computer.id)).toEqual([3])
    // 当前用户未就绪时，不因为 ownerUserId 也是 null 而误认为无主机器属于任何人
    expect(filterMyComputers(list, null)).toEqual([])
  })

  it('默认取最近活跃的电脑，同活跃时间取最近创建的', () => {
    const bySeen = [
      ownedComputer(1, { ownerUserId: 7, lastSeenAt: 100, createdAt: 9 }),
      ownedComputer(2, { ownerUserId: 7, lastSeenAt: 300, createdAt: 1 }),
    ]
    expect(pickDefaultComputer(bySeen)?.id).toBe(2)

    const byCreated = [
      ownedComputer(1, { ownerUserId: 7, lastSeenAt: null, createdAt: 5 }),
      ownedComputer(2, { ownerUserId: 7, lastSeenAt: null, createdAt: 9 }),
    ]
    expect(pickDefaultComputer(byCreated)?.id).toBe(2)

    expect(pickDefaultComputer([])).toBeNull()
  })
})
