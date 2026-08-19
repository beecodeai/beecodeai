import { beforeEach, describe, expect, it, vi } from 'vitest'

const existsSync = vi.hoisted(() => vi.fn(() => true))
const runLoginShellProcess = vi.hoisted(() => vi.fn())
const getRepoLoginEnvironment = vi.hoisted(() => vi.fn())

vi.mock('node:fs', () => ({ existsSync }))
vi.mock('../../src/services/login-shell.js', () => {
  class LoginShellCommandError extends Error {
    constructor(
      public readonly kind: string,
      message: string,
      public readonly details: { exitCode?: number | null; stderr?: Buffer } = {},
    ) {
      super(message)
    }

    get exitCode(): number | null | undefined {
      return this.details.exitCode
    }

    get stderr(): Buffer | undefined {
      return this.details.stderr
    }
  }

  return { LoginShellCommandError, runLoginShellProcess, getRepoLoginEnvironment }
})

import { getGitStatus } from '../../src/handlers/git-status.js'
import { LoginShellCommandError } from '../../src/services/login-shell.js'

describe('getGitStatus diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    existsSync.mockReturnValue(true)
  })
  it.each([
    [
      'timeout',
      new LoginShellCommandError('timeout', 'git status timed out after 5000ms'),
      'timeout',
    ],
    [
      'output limit',
      new LoginShellCommandError('output_overflow', 'git status stdout exceeded 1000000 bytes'),
      'output_limit',
    ],
    [
      'git not found',
      new LoginShellCommandError('nonzero_exit', 'git status failed with exit code 127', {
        exitCode: 127,
      }),
      'git_not_found',
    ],
    [
      'command failure',
      new LoginShellCommandError('nonzero_exit', 'git status failed with exit code 128', {
        exitCode: 128,
      }),
      'command_failed',
    ],
  ] as const)('maps %s to an explicit diagnostic reason', async (_name, error, reason) => {
    runLoginShellProcess.mockRejectedValueOnce(error)

    await expect(getGitStatus('/workdir')).resolves.toMatchObject({
      status: 'error',
      reason,
    })
  })

  it('does not expose a partial status when output exceeds its limit', async () => {
    runLoginShellProcess.mockRejectedValueOnce(
      new LoginShellCommandError('output_overflow', 'git status stdout exceeded 1000000 bytes'),
    )

    const result = await getGitStatus('/workdir')
    expect(result).toMatchObject({ status: 'error', reason: 'output_limit' })
    expect(result).not.toHaveProperty('changes')
    expect(result).not.toHaveProperty('branch')
  })

  it('returns not_git before starting a command when the git marker is absent', async () => {
    existsSync.mockReturnValueOnce(false)

    await expect(getGitStatus('/not-a-repository')).resolves.toEqual({ status: 'not_git' })
    expect(runLoginShellProcess).not.toHaveBeenCalled()
  })

  it('uses the repository login snapshot when repo identity is provided', async () => {
    getRepoLoginEnvironment.mockResolvedValueOnce({ PATH: '/repo/bin' })
    runLoginShellProcess.mockResolvedValueOnce({
      stdout: Buffer.from('# branch.oid abcdef\0# branch.head main\0'),
      stderr: Buffer.alloc(0),
    })

    await expect(getGitStatus('/workdir', '/workdir', { repoId: 42 })).resolves.toMatchObject({
      status: 'git',
    })
    expect(getRepoLoginEnvironment).toHaveBeenCalledWith(42, '/workdir')
    expect(runLoginShellProcess).toHaveBeenCalledWith(
      expect.objectContaining({ resolvedEnv: { PATH: '/repo/bin' } }),
    )
  })

  it('allows another event-loop task to complete while git status is pending', async () => {
    let resolveCommand: (result: { stdout: Buffer; stderr: Buffer }) => void
    runLoginShellProcess.mockImplementationOnce(
      () =>
        new Promise<{ stdout: Buffer; stderr: Buffer }>((resolve) => {
          resolveCommand = resolve
        }),
    )

    const status = getGitStatus('/workdir')
    let timerCompleted = false
    await new Promise<void>((resolve) => {
      setTimeout(() => {
        timerCompleted = true
        resolve()
      }, 0)
    })

    expect(timerCompleted).toBe(true)
    resolveCommand!({
      stdout: Buffer.from('# branch.oid abcdef\0# branch.head main\0'),
      stderr: Buffer.alloc(0),
    })
    await expect(status).resolves.toMatchObject({ status: 'git', isClean: true })
  })
})
