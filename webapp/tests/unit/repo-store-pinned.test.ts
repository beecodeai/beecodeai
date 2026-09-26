import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { RepoConfig } from '@/services/repo-store'

const { setPinnedMock } = vi.hoisted(() => ({ setPinnedMock: vi.fn() }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ repo: { setPinned: setPinnedMock } }),
}))

import { useRepoStore } from '@/services/repo-store'

const config = (pinnedAt: number | null) =>
  ({ id: 1, name: 'repo', pinnedAt }) as unknown as RepoConfig

describe('repo-store setPinned', () => {
  beforeEach(() => {
    setPinnedMock.mockReset()
    useRepoStore.setState({ repos: [config(null)], loading: false, error: null })
  })

  it('置顶调用 SDK 并更新内存中的 pinnedAt', async () => {
    setPinnedMock.mockResolvedValue({ id: 1, pinnedAt: 123 })
    const result = await useRepoStore.getState().setPinned(1, true)
    expect(setPinnedMock).toHaveBeenCalledWith({ id: 1, pinned: true })
    expect(result).toBe(123)
    expect(useRepoStore.getState().repos[0].pinnedAt).toBe(123)
  })

  it('取消置顶把内存 pinnedAt 置回 null', async () => {
    setPinnedMock.mockResolvedValue({ id: 1, pinnedAt: null })
    await useRepoStore.getState().setPinned(1, false)
    expect(useRepoStore.getState().repos[0].pinnedAt).toBeNull()
  })
})
