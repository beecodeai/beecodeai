import { describe, expect, it } from 'vitest'
import {
  cloneFailureReason,
  GIT_FAILURE_HINT,
  redactCredentials,
  withFailureReason,
  withGitNonInteractive,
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
    // 原文保持不动，后面只多一句通用提示。
    expect((result as Error).message).toBe(
      `git clone failed with exit code 128: Host key verification failed.。${GIT_FAILURE_HINT}`,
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
      `git clone failed with exit code 128: ssh: Could not resolve hostname nonexistent.invalid: Name or service not known。${GIT_FAILURE_HINT}`,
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

  it('shows the git reason as-is plus one generic hint', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git clone failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          "fatal: could not read Username for 'http://gitea.local:3000': terminal prompts disabled\n",
        ),
      },
    )

    const message = (withFailureReason(error) as Error).message

    // 原始错误原样带上，不分类、不猜原因。
    expect(message).toContain('could not read Username')
    expect(message).toContain('terminal prompts disabled')
    // 只有一句通用提示，不绑定实现细节，也不指向具体产品的配置入口。
    expect(message).toContain(GIT_FAILURE_HINT)
    expect(message).not.toContain('Gitea')
    expect(message).not.toContain('Git 凭据')
  })

  it('redacts credentials when the failure reason is shown to the user', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git clone failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          "fatal: could not read Username for 'https://user:secret@git.example.com/o/r.git': terminal prompts disabled\n",
        ),
      },
    )

    const message = (withFailureReason(error) as Error).message

    // 原始错误回到用户面前之后，URL 里的 userinfo 仍必须脱敏。
    expect(message).toContain('https://***@git.example.com/o/r.git')
    expect(message).not.toContain('secret')
  })

  it('recognises the credential failure when a helper noise line comes first', () => {
    // 实测顺序：凭据助手的噪音行在前，真正的认证失败在后。
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git clone failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          "fatal: Unable to persist credentials with the 'wincredman' credential store.\nfatal: could not read Username for 'http://gitea.local:3000': terminal prompts disabled\n",
        ),
      },
    )

    const message = (withFailureReason(error) as Error).message

    // 选中诊断行（不是助手噪音），同样只附带通用提示。
    expect(message).toContain('could not read Username')
    expect(message).toContain(GIT_FAILURE_HINT)
  })

  it('passes 401 through without guessing why authentication failed', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git ls-remote failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          "fatal: unable to access 'http://gitea.local:3000/o/r.git/': The requested URL returned error: 401\n",
        ),
      },
    )

    const message = (withFailureReason(error) as Error).message

    // 401 分不清「没带凭据」还是「凭据不对」，所以只给原文 + 通用提示。
    expect(message).toContain('returned error: 401')
    expect(message).toContain(GIT_FAILURE_HINT)
  })

  it('passes Authentication failed through as-is', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git clone failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from("fatal: Authentication failed for 'http://git.example.com/o/r.git/'\n"),
      },
    )

    const message = (withFailureReason(error) as Error).message

    expect(message).toContain('Authentication failed')
    expect(message).toContain(GIT_FAILURE_HINT)
  })

  it('passes 403 through as-is', () => {
    const error = new LoginShellCommandError(
      'nonzero_exit',
      'git clone failed with exit code 128',
      {
        exitCode: 128,
        stderr: Buffer.from(
          "fatal: unable to access 'http://gitea.local:3000/o/r.git/': The requested URL returned error: 403\n",
        ),
      },
    )

    const message = (withFailureReason(error) as Error).message

    expect(message).toContain('returned error: 403')
    expect(message).toContain(GIT_FAILURE_HINT)
    expect(message).not.toContain('Gitea')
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

describe('withGitNonInteractive', () => {
  it('disables terminal and GUI credential prompts so git fails fast', () => {
    expect(withGitNonInteractive({ PATH: '/bin' })).toEqual({
      PATH: '/bin',
      GIT_TERMINAL_PROMPT: '0',
      // 空值 = 没有 askpass：不让 git 拉起 GUI 去问口令
      GIT_ASKPASS: '',
      GCM_INTERACTIVE: 'never',
    })
  })
})

describe('withSshHostKeyAcceptance', () => {
  const option = '-o StrictHostKeyChecking=accept-new -o BatchMode=yes'
  const androidWrapper = '/data/user/0/app/files/runtime/usr/bin/ssh-git'

  it('sets accept-new so the first connection records the host key', () => {
    expect(withSshHostKeyAcceptance({ PATH: '/bin' }, 'linux')).toEqual({
      PATH: '/bin',
      GIT_SSH_COMMAND: `ssh ${option}`,
    })
  })

  it('appends to an existing GIT_SSH_COMMAND instead of replacing the user command', () => {
    expect(
      withSshHostKeyAcceptance({ GIT_SSH_COMMAND: 'ssh -o ProxyCommand="nc %h %p"' }, 'linux'),
    ).toEqual({
      GIT_SSH_COMMAND: `ssh -o ProxyCommand="nc %h %p" ${option}`,
    })
  })

  it('keeps setting GIT_SSH_COMMAND on non-Android even when GIT_SSH exists', () => {
    expect(withSshHostKeyAcceptance({ GIT_SSH: '/usr/local/bin/plink' }, 'darwin')).toEqual({
      GIT_SSH: '/usr/local/bin/plink',
      GIT_SSH_COMMAND: `ssh ${option}`,
    })
  })

  it('keeps appending on non-Android when both variables exist', () => {
    expect(
      withSshHostKeyAcceptance(
        { GIT_SSH: '/usr/local/bin/plink', GIT_SSH_COMMAND: 'ssh -o ProxyCommand="nc %h %p"' },
        'win32',
      ),
    ).toEqual({
      GIT_SSH: '/usr/local/bin/plink',
      GIT_SSH_COMMAND: `ssh -o ProxyCommand="nc %h %p" ${option}`,
    })
  })

  it('leaves the Android App wrapper alone instead of shadowing it with GIT_SSH_COMMAND', () => {
    expect(withSshHostKeyAcceptance({ GIT_SSH: androidWrapper }, 'android')).toEqual({
      GIT_SSH: androidWrapper,
    })
  })

  it('drops an inherited GIT_SSH_COMMAND on Android when the App wrapper exists', () => {
    expect(
      withSshHostKeyAcceptance(
        {
          GIT_SSH: androidWrapper,
          GIT_SSH_COMMAND: 'ssh -o ProxyCommand="nc %h %p"',
          PATH: '/bin',
        },
        'android',
      ),
    ).toEqual({ GIT_SSH: androidWrapper, PATH: '/bin' })
  })

  it('keeps the current behavior on Android when the App wrapper is absent', () => {
    expect(withSshHostKeyAcceptance({ GIT_SSH_COMMAND: 'ssh -o Foo' }, 'android')).toEqual({
      GIT_SSH_COMMAND: `ssh -o Foo ${option}`,
    })
    expect(withSshHostKeyAcceptance({ PATH: '/bin' }, 'android')).toEqual({
      PATH: '/bin',
      GIT_SSH_COMMAND: `ssh ${option}`,
    })
  })
})
