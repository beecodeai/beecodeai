import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearTestSessionContext, setTestSessionContext } from '../helpers/session-context'

const { serverApiCall, output } = vi.hoisted(() => ({
  serverApiCall: vi.fn(),
  output: vi.fn(),
}))

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return { ...actual, serverApiCall, output }
})

import { Command } from 'commander'
import { registerPullRequestCommands } from '../../src/cli/commands/pr.js'

describe('pr CLI', () => {
  beforeEach(() => {
    serverApiCall.mockReset()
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
    serverApiCall.mockResolvedValue({ title: 'PR' })

    await run(['view', '--url', 'https://github.com/acme/app/pull/12'])

    expect(serverApiCall).toHaveBeenCalledWith('pull-request/view', {
      url: 'https://github.com/acme/app/pull/12',
    })
    expect(output).toHaveBeenCalledWith({ title: 'PR' }, expect.any(Function))
  })

  it('merges using only identity derived from the current task context', async () => {
    serverApiCall.mockResolvedValue({ outcome: 'merged' })

    await run(['merge', '--url', 'https://github.com/acme/app/pull/12'])

    expect(serverApiCall).toHaveBeenCalledWith('pull-request/merge', {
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
    serverApiCall.mockResolvedValue(result)

    await run(['merge', '--url', 'https://github.com/acme/app/pull/12'])

    expect(output).toHaveBeenCalledWith(result, expect.any(Function))
    expect(process.exitCode).toBe(1)
  })
})
