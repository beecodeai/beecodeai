import { describe, expect, it, vi } from 'vitest'
import { taskWorkdir } from '../../src/services/task-paths'
import {
  prepareExecutionWorkdir,
  repoPreparationWarning,
} from '../../src/session-manager/session-composition'

const TASK_ID = 11
const AGENT_ID = 22
const WORKDIR = taskWorkdir(TASK_ID, AGENT_ID)

const context = (repo: Record<string, unknown>) =>
  ({
    task: { id: TASK_ID },
    agent: { id: AGENT_ID },
    repo: {
      id: 33,
      repoType: 'builtin_gitea',
      gitUrl: 'https://gitea.test/beecodeai/repo-33.git',
      branch: 'main',
      allowInitScript: true,
      workdirCacheJson: null,
      ...repo,
    },
  }) as never

const prepareManagedRoot = async () => WORKDIR

describe('prepareExecutionWorkdir', () => {
  it('clones builtin_gitea with the same git parameters as git', async () => {
    const prepareRepository = vi.fn(async () => [])

    await expect(
      prepareExecutionWorkdir(
        context({ repoType: 'builtin_gitea' }),
        prepareManagedRoot,
        prepareRepository,
      ),
    ).resolves.toEqual({ path: WORKDIR })
    expect(prepareRepository).toHaveBeenCalledWith(WORKDIR, {
      id: 33,
      gitUrl: 'https://gitea.test/beecodeai/repo-33.git',
      branch: 'main',
      allowInitScript: true,
      workdirCacheJson: null,
    })
  })

  it('does not clone local_path or empty repos', async () => {
    for (const repo of [
      { repoType: 'local_path', gitUrl: null, branch: null, localPath: '/srv/example' },
      { repoType: 'empty', gitUrl: null, branch: null },
    ]) {
      const prepareRepository = vi.fn(async () => [])
      await prepareExecutionWorkdir(context(repo), prepareManagedRoot, prepareRepository)
      expect(prepareRepository).not.toHaveBeenCalled()
    }
  })

  it('carries the git failure reason into the warning shown to Agent and user', async () => {
    const prepareRepository = vi.fn(async () => [
      'git clone failed with exit code 128: Host key verification failed.',
    ])

    const result = await prepareExecutionWorkdir(context({}), prepareManagedRoot, prepareRepository)

    expect(result).toEqual({
      path: WORKDIR,
      warning: repoPreparationWarning('Host key verification failed.'),
    })
    expect(result.warning).toContain('原因：Host key verification failed.')
    // clone 失败不等于空目录：可能是旧内容，文案不能承诺「空白」或「代码可用」。
    expect(result.warning).toContain('可能是空白或旧内容')
    expect(result.warning).not.toContain('代码已准备')
  })

  it('warns instead of cloning a builtin_gitea repo that has no Git URL yet', async () => {
    const prepareRepository = vi.fn(async () => [])

    await expect(
      prepareExecutionWorkdir(
        context({ repoType: 'builtin_gitea', gitUrl: null }),
        prepareManagedRoot,
        prepareRepository,
      ),
    ).resolves.toEqual({
      path: WORKDIR,
      warning: '代码库配置无效，当前工作目录可能是已有旧内容或空白目录。',
    })
    expect(prepareRepository).not.toHaveBeenCalled()
  })
})
