import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoConfig } from '@/services/repo-store'

const { setVisibilityMock } = vi.hoisted(() => ({ setVisibilityMock: vi.fn() }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ repo: { setVisibility: setVisibilityMock } }),
}))

import { useRepoStore } from '@/services/repo-store'

const config = (overrides: Partial<RepoConfig> = {}) =>
  ({
    id: 1,
    name: 'repo',
    pinnedAt: 5,
    visibility: 'internal',
    canGovern: true,
    ...overrides,
  }) as unknown as RepoConfig

/** repo/setVisibility 返回的 detail：不含 pinnedAt（store 需保留原值）。 */
const response = (visibility: unknown, canGovern: unknown) => ({
  id: 1,
  ownerUserId: null,
  name: 'repo',
  repoType: 'git',
  computerId: null,
  gitUrl: 'git:x',
  branch: 'main',
  description: null,
  subdirectory: null,
  localPath: null,
  allowInitScript: false,
  initSh: null,
  workdirCacheJson: null,
  credentialIds: [],
  canManage: true,
  visibility,
  canGovern,
  createdAt: 1,
  updatedAt: 2,
  deletedAt: null,
  owner: null,
  members: [],
  agents: [],
})

describe('repo-store setVisibility', () => {
  beforeEach(() => {
    setVisibilityMock.mockReset()
    useRepoStore.setState({ repos: [config()], loading: false, error: null })
  })

  it('调用 SDK、映射 visibility/canGovern 并保留原 pinnedAt', async () => {
    setVisibilityMock.mockResolvedValue(response('private', true))
    await useRepoStore.getState().setVisibility(1, 'private')
    expect(setVisibilityMock).toHaveBeenCalledWith({ id: 1, visibility: 'private' })
    const repo = useRepoStore.getState().repos[0]
    expect(repo.visibility).toBe('private')
    expect(repo.canGovern).toBe(true)
    expect(repo.pinnedAt).toBe(5)
  })

  it('旧 Server 缺字段时回落 internal/false（新 App 不显示更改入口）', async () => {
    setVisibilityMock.mockResolvedValue(response(undefined, undefined))
    await useRepoStore.getState().setVisibility(1, 'private')
    const repo = useRepoStore.getState().repos[0]
    expect(repo.visibility).toBe('internal')
    expect(repo.canGovern).toBe(false)
  })
})
