import { describe, expect, it } from 'vitest'
import { validateTaskAgentComputerConstraint } from '@/services/task-computer-constraint.js'

const agents = [
  { id: 'agent-a', computerId: 'computer-a' },
  { id: 'agent-b', computerId: 'computer-b' },
]

describe('validateTaskAgentComputerConstraint', () => {
  it('allows a Git Task to use Agents from multiple Computers', () => {
    expect(
      validateTaskAgentComputerConstraint({
        repo: { repoType: 'git', computerId: null },
        agents,
        activeAgentIds: ['agent-a'],
        pausedAgentIds: ['agent-b'],
        executorAgentId: 'agent-a',
        reviewerAgentId: 'agent-b',
      }),
    ).toBeNull()
  })

  it('rejects any active, paused, or role Agent outside a local_path Repo Computer', () => {
    const base = {
      repo: { repoType: 'local_path' as const, computerId: 'computer-a' },
      agents,
      activeAgentIds: ['agent-a'],
      pausedAgentIds: [] as string[],
      executorAgentId: 'agent-a' as string | null,
      reviewerAgentId: null as string | null,
    }
    expect(
      validateTaskAgentComputerConstraint({ ...base, pausedAgentIds: ['agent-b'] }),
    ).toMatchObject({ agentId: 'agent-b', repoComputerId: 'computer-a' })
    expect(
      validateTaskAgentComputerConstraint({ ...base, reviewerAgentId: 'agent-b' }),
    ).toMatchObject({ agentId: 'agent-b', repoComputerId: 'computer-a' })
  })

  it('fails closed when an assigned Agent cannot be resolved', () => {
    expect(
      validateTaskAgentComputerConstraint({
        repo: { repoType: 'local_path', computerId: 'computer-a' },
        agents,
        activeAgentIds: ['missing'],
        pausedAgentIds: [],
        executorAgentId: null,
        reviewerAgentId: null,
      }),
    ).toMatchObject({ agentId: 'missing', agentComputerId: null })
  })
})

import { applyTaskAgentChanges } from '@/services/task-computer-constraint.js'

describe('applyTaskAgentChanges', () => {
  it('validates the final membership and roles after canonical changes', () => {
    expect(
      applyTaskAgentChanges(
        {
          activeAgentIds: ['agent-a'],
          pausedAgentIds: ['agent-b'],
          executorAgentId: 'agent-a',
          reviewerAgentId: 'agent-b',
        },
        [
          { action: 'resume_agent', agent_id: 'agent-b' },
          { action: 'assign_role', role: 'executor', to_agent_id: 'agent-b' },
        ],
      ),
    ).toEqual({
      activeAgentIds: ['agent-a', 'agent-b'],
      pausedAgentIds: [],
      executorAgentId: 'agent-b',
      reviewerAgentId: 'agent-b',
    })
  })
})
