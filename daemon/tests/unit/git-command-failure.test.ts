import { describe, expect, it } from 'vitest'
import {
  cloneFailureReason,
  redactCredentials,
  withFailureReason,
  withSshHostKeyAcceptance,
} from '../../src/services/git-command'
import { LoginShellCommandError } from '../../src/services/login-shell'

describe('withFailureReason', () => {
  it('carries the first git stderr line into the message', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git clone failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          '\nHost key verification failed.\nfatal: Could not read from remote repository\n',
        ),
      },
    )

    const result = withFailureReason(error)

    expect(result).toBeInstanceOf(LoginShellCommandError)
    expect((result as Error).message).toBe(
      'git clone failed with exit code 128: Host key verification failed.',
    )
  })

  it('skips git progress lines and picks the diagnostic line', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git clone failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          "正克隆到 '/home/worker/.cache/6'...\nssh: Could not resolve hostname nonexistent.invalid: Name or service not known\nfatal: Could not read from remote repository.\n",
        ),
      },
    )

    const message = (withFailureReason(error) as Error).message

    expect(message).toBe(
      'git clone failed with exit code 128: ssh: Could not resolve hostname nonexistent.invalid: Name or service not known',
    )
    expect(message).not.toContain('/home/worker')
  })

  it('redacts credentials embedded in URLs', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git fetch failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          "fatal: unable to access 'https://glcbt-token@git.example.com/o/r.git/'",
        ),
      },
    )

    const message = (withFailureReason(error) as Error).message

    expect(message).toContain('https://***@git.example.com/o/r.git/')
    expect(message).not.toContain('glcbt-token')
  })

  it('leaves errors without stderr untouched', () => {
    const error = new LoginShellCommandError('spawn', 'git clone failed to start')

    expect(withFailureReason(error)).toBe(error)
  })
})

describe('cloneFailureReason', () => {
  it('extracts the reason from the wrapped git error', () => {
    expect(
      cloneFailureReason('git clone failed with exit code 128: Host key verification failed.'),
    ).toBe('Host key verification failed.')
  })

  it('keeps the whole message when it is not a wrapped exit error', () => {
    expect(cloneFailureReason('git was not found in the user login PATH')).toBe(
      'git was not found in the user login PATH',
    )
  })
})

describe('redactCredentials', () => {
  it('only touches URL userinfo', () => {
    expect(redactCredentials('see git@github.com:o/r.git and https://u:p@h/x')).toBe(
      'see git@github.com:o/r.git and https://***@h/x',
    )
  })
})

describe('withSshHostKeyAcceptance', () => {
  it('sets accept-new so the first connection records the host key', () => {
    expect(withSshHostKeyAcceptance({ PATH: '/bin' })).toEqual({
      PATH: '/bin',
      GIT_SSH_COMMAND: 'ssh -o StrictHostKeyChecking=accept-new',
    })
  })

  it('appends to an existing GIT_SSH_COMMAND instead of replacing the user command', () => {
    expect(withSshHostKeyAcceptance({ GIT_SSH_COMMAND: 'ssh -o ProxyCommand="nc %h %p"' })).toEqual(
      {
        GIT_SSH_COMMAND: 'ssh -o ProxyCommand="nc %h %p" -o StrictHostKeyChecking=accept-new',
      },
    )
  })
})
