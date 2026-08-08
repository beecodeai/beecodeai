import { describe, expect, it, vi } from 'vitest'

const runLoginShellProcess = vi.hoisted(() => vi.fn())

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

  return {
    LoginShellCommandError,
    buildLoginSeed: () => ({}),
    runLoginShellProcess,
  }
})

import { LoginShellCommandError } from '../../src/services/login-shell.js'
import { runPullRequestCommand } from '../../src/services/pull-request-adapters.js'

describe('runPullRequestCommand', () => {
  it('reports login-shell exit 127 as a missing platform tool', async () => {
    runLoginShellProcess.mockRejectedValue(
      new LoginShellCommandError('nonzero_exit', 'gh failed with exit code 127', {
        exitCode: 127,
        stderr: Buffer.from('bash: gh: command not found\n'),
      }),
    )

    await expect(runPullRequestCommand('gh', ['pr', 'view'])).resolves.toMatchObject({
      succeeded: false,
      exit_code: 127,
      failure_reason: 'not_installed',
      diagnostic: 'bash: gh: command not found',
    })
  })
})
