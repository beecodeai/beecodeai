import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  getRepoLoginEnvironment: vi.fn(async () => ({ PATH: '/repo/bin' })),
  runLoginShellProcess: vi.fn(async () => Buffer.alloc(0)),
}))

vi.mock('../../src/services/login-shell.js', () => ({
  getRepoLoginEnvironment: mocks.getRepoLoginEnvironment,
  runLoginShellProcess: mocks.runLoginShellProcess,
}))

import { runGitCommand } from '../../src/services/git-command.js'

describe('Git command login environment scope', () => {
  it('uses the repo snapshot selected by repo ID and cwd', async () => {
    await runGitCommand(['fetch', 'origin'], {
      repoId: 42,
      cwd: '/cache/repo',
      timeoutMs: 1_000,
    })

    expect(mocks.getRepoLoginEnvironment).toHaveBeenCalledWith(42, '/cache/repo')
    expect(mocks.runLoginShellProcess).toHaveBeenCalledWith(
      expect.objectContaining({
        resolvedEnv: {
          PATH: '/repo/bin',
          GIT_SSH_COMMAND: 'ssh -o StrictHostKeyChecking=accept-new',
        },
      }),
    )
  })
})
