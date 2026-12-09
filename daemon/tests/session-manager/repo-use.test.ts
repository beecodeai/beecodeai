import { describe, expect, it } from 'vitest'
import { materializeRepoUse } from '../../src/session-manager/session-composition'
import type { RepoUseParams } from '../../src/session-manager/session-manager-contract'

const localPathParams: RepoUseParams = {
  repoId: 7,
  name: 'shared-sdk',
  repoType: 'local_path',
  gitUrl: null,
  branch: null,
  localPath: '/srv/shared-sdk',
  computerId: 42,
}

const gitParams = (overrides: Partial<RepoUseParams> = {}): RepoUseParams => ({
  repoId: 7,
  name: 'shared-sdk',
  repoType: 'git',
  gitUrl: 'https://example.test/shared-sdk.git',
  branch: 'main',
  localPath: null,
  computerId: null,
  ...overrides,
})

describe('materializeRepoUse — 无克隆分支', () => {
  it('local_path 在本机时直接返回本机路径', async () => {
    await expect(materializeRepoUse(9, localPathParams, 42)).resolves.toEqual({
      repoId: 7,
      name: 'shared-sdk',
      path: '/srv/shared-sdk',
    })
  })

  it('local_path 绑定在其他电脑时拒绝', async () => {
    await expect(
      materializeRepoUse(9, { ...localPathParams, computerId: 43 }, 42),
    ).rejects.toMatchObject({ code: 'PermissionDenied' })
  })

  it('local_path 缺少路径时按配置无效拒绝', async () => {
    await expect(
      materializeRepoUse(9, { ...localPathParams, localPath: null }, 42),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('git 缺少 url 或 branch 时在克隆前拒绝', async () => {
    await expect(materializeRepoUse(9, gitParams({ gitUrl: null }), 42)).rejects.toMatchObject({
      code: 'InvalidParams',
    })
    await expect(materializeRepoUse(9, gitParams({ branch: null }), 42)).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('builtin_gitea 按 git 语义：缺 url 或 branch 时在克隆前拒绝', async () => {
    await expect(
      materializeRepoUse(9, gitParams({ repoType: 'builtin_gitea', gitUrl: null }), 42),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
    await expect(
      materializeRepoUse(9, gitParams({ repoType: 'builtin_gitea', branch: null }), 42),
    ).rejects.toMatchObject({ code: 'InvalidParams' })
  })
})
