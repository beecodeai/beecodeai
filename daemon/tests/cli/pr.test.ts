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

  it('views one explicit PR URL through the current task executor Session', async () => {
    serverApiCall.mockResolvedValue({ title: 'PR' })

    await run(['view', '--url', 'https://github.com/acme/app/pull/12'])

    expect(serverApiCall).toHaveBeenCalledWith('pullRequest/view', {
      taskId: 'repo_390',
      url: 'https://github.com/acme/app/pull/12',
    })
    expect(output).toHaveBeenCalledWith({ title: 'PR' }, expect.any(Function))
  })

  it('merges using only the strict route body and current task context header', async () => {
    serverApiCall.mockResolvedValue({ outcome: 'merged' })

    await run(['merge', '--url', 'https://github.com/acme/app/pull/12'])

    expect(serverApiCall).toHaveBeenCalledWith('pullRequest/merge', {
      taskId: 'repo_390',
      url: 'https://github.com/acme/app/pull/12',
    })
    expect(process.exitCode).toBeUndefined()
  })

  it.each(['view', 'merge'])('%s fails before HTTP without a task context', async (command) => {
    clearTestSessionContext()
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never)
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await run([command, '--url', 'https://github.com/acme/app/pull/12'])

    expect(error).toHaveBeenCalledWith('错误:', '无法确定 Task 上下文：缺少 session context')
    expect(exit).toHaveBeenCalledWith(1)
    expect(serverApiCall).not.toHaveBeenCalled()
    exit.mockRestore()
    error.mockRestore()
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
