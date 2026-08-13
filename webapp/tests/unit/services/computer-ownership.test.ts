import { describe, expect, it } from 'vitest'
import {
  getComputerLabel,
  getComputerOwnedAgentLabel,
  groupAgentsByComputer,
} from '@/services/computer-ownership'

const computers = [
  { id: 'computer-a', display_name: 'Alpha', deleted_at: null, created_at: 1, updated_at: 1 },
  { id: 'computer-b', display_name: 'Beta', deleted_at: 2, created_at: 1, updated_at: 2 },
]

const agents = [
  { id: 'zeta', computerId: 'computer-a', order: null },
  { id: 'alpha', computerId: 'computer-a', order: 1 },
  { id: 'orphan', computerId: 'computer-x', order: null },
]

describe('Computer ownership labels', () => {
  it('preserves normal, deleted, and unknown Computer identities', () => {
    expect(getComputerLabel('computer-a', computers)).toBe('Alpha')
    expect(getComputerLabel('computer-b', computers)).toBe('Beta（已删除）')
    expect(getComputerLabel('computer-x', computers)).toBe('computer-x（未知 Computer）')
    expect(getComputerOwnedAgentLabel(agents[0], computers)).toBe('Alpha / zeta')
  })

  it('groups deterministically by Computer and Agent order', () => {
    expect(
      groupAgentsByComputer(agents, computers).map((group) => [
        group.label,
        group.agents.map((a) => a.id),
      ]),
    ).toEqual([
      ['Alpha', ['alpha', 'zeta']],
      ['computer-x（未知 Computer）', ['orphan']],
    ])
  })
})
