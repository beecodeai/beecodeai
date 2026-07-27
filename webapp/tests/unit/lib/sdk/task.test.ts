import { describe, expect, it, vi } from 'vitest'
import { TaskModule } from '../../../../src/lib/sdk/modules/task.js'

describe('TaskModule.updateAgents', () => {
  it('sends an independent role assignment through the shared SDK contract', async () => {
    const post = vi.fn().mockResolvedValue({})
    const task = new TaskModule({ post } as never)

    await task.updateAgents({
      id: 'repo_1',
      changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'agent-a' }],
      author_id: 'boss',
      author_type: 'human',
    })

    expect(post).toHaveBeenCalledWith('task/updateAgents', {
      id: 'repo_1',
      changes: [{ action: 'assign_role', role: 'executor', to_agent_id: 'agent-a' }],
      author_id: 'boss',
      author_type: 'human',
    })
  })
})
