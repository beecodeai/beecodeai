import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearTestSessionContext, setTestSessionContext } from '../helpers/session-context'

const { apiCall, output } = vi.hoisted(() => ({
  apiCall: vi.fn(),
  output: vi.fn(),
}))

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return { ...actual, apiCall, output }
})

import { Command } from 'commander'
import { registerPullRequestCommands } from '../../src/cli/commands/pr.js'

describe('pr CLI', () => {
  beforeEach(() => {
    apiCall.mockReset()
    output.mockReset()
    setTestSessionContext({ agentId: 'example', taskId: 'repo_390' })
    process.exitCode = undefined
  })

  afterEach(() => {
    clearTestSessionContext()
    process.exitCode = undefined
  })

  async function run(args: string[]): Promise<void> {
    const program = new Command()
    registerPullRequestCommands(program)
    await program.parseAsync(['node', 'test', 'pr', ...args])
  }

  it('views one explicit PR URL without requiring author identity', async () => {
    clearTestSessionContext()
    apiCall.mockResolvedValue({ title: 'PR' })

    await run(['view', '--url', 'https://github.com/acme/app/pull/12'])

    expect(apiCall).toHaveBeenCalledWith('pull-request/view', {
      url: 'https://github.com/acme/app/pull/12',
    })
    expect(output).toHaveBeenCalledWith({ title: 'PR' }, expect.any(Function))
  })

  it('merges using only identity derived from the current task context', async () => {
    apiCall.mockResolvedValue({ outcome: 'merged' })

    await run(['merge', '--url', 'https://github.com/acme/app/pull/12'])

    expect(apiCall).toHaveBeenCalledWith('pull-request/merge', {
      task_id: 'repo_390',
      url: 'https://github.com/acme/app/pull/12',
      author_id: 'example',
      author_type: 'agent',
      author_task_id: 'repo_390',
    })
    expect(process.exitCode).toBeUndefined()
  })

  it('returns a non-zero exit code when the platform does not confirm the merge', async () => {
    const result = {
      outcome: 'not_merged',
      diagnostic: 'branch protection blocked the merge',
    }
    apiCall.mockResolvedValue(result)

    await run(['merge', '--url', 'https://github.com/acme/app/pull/12'])

    expect(output).toHaveBeenCalledWith(result, expect.any(Function))
    expect(process.exitCode).toBe(1)
  })
})
