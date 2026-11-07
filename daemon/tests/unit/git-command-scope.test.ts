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
        // 凭据助手必须在命令行层清空：Git for Windows 的 helper-selector 在助手层弹 GUI，
        // 环境变量管不到它，实测会把 clone 挂满 120 秒且不产生 stderr。
        // 三个「会等人」的入口都要在命令行层关掉：凭据助手、askpass、编辑器
        args: [
          '-c',
          'credential.helper=',
          '-c',
          'core.askPass=',
          '-c',
          'core.editor=true',
          'fetch',
          'origin',
        ],
        resolvedEnv: {
          PATH: '/repo/bin',
          GIT_SSH_COMMAND: 'ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes',
          // daemon 的 git 没有 TTY：两个开关保证缺凭据时立刻失败，不弹窗等人。
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '',
          GCM_INTERACTIVE: 'never',
        },
      }),
    )
  })
})
