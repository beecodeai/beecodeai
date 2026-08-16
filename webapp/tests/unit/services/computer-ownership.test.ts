import { describe, expect, it } from 'vitest'
import {
  getComputerLabel,
  getComputerOwnedAgentLabel,
  groupAgentsByComputer,
} from '@/services/computer-ownership'

const computers = [
  { id: 1, name: 'Alpha', deletedAt: null, createdAt: 1, updatedAt: 1 },
  { id: 2, name: 'Beta', deletedAt: 2, createdAt: 1, updatedAt: 2 },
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
    expect(getComputerLabel(99, computers)).toBe('99（未知 Computer）')
    expect(getComputerOwnedAgentLabel(agents[0], computers)).toBe('Alpha / Zeta · #11')
  })

  it('groups deterministically by Computer and Agent order', () => {
    expect(
      groupAgentsByComputer(agents, computers).map((group) => [
        group.label,
        group.agents.map((a) => a.id),
      ]),
    ).toEqual([
      ['99（未知 Computer）', [13]],
      ['Alpha', [12, 11]],
    ])
  })
})
