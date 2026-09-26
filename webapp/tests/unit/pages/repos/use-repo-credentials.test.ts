import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'

const list = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: { list: (...args: unknown[]) => list(...args) },
  }),
}))

import { useRepoOwnedCredentials } from '@/pages/repos/use-repo-credentials'

const credential = (overrides: Partial<CredentialSummary>): CredentialSummary => ({
  id: 1,
  name: 'Cred',
  description: '',
  instructions: '',
  envConfigured: false,
  repoId: 7,
  ownerRepoId: 7,
  ownerRepoName: 'Repo',
  ownerUserId: null,
  ownerName: null,
  scope: 'repo',
  autoMaterialize: false,
  canManage: true,
  frozen: false,
  files: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

describe('useRepoOwnedCredentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('按 repoId 调 credential/list，返回可用凭证并统计自动带上', async () => {
    list.mockResolvedValue([
      credential({ id: 1, name: 'A', autoMaterialize: true }),
      credential({ id: 2, name: 'B', autoMaterialize: false }),
    ])
    const { result } = renderHook(() => useRepoOwnedCredentials(7))
    await waitFor(() => expect(result.current.owned).toHaveLength(2))
    expect(list).toHaveBeenCalledWith({ repoId: 7 })
    expect(result.current.autoCount).toBe(1)
  })

  it('加载失败给出错误，reload 后可恢复', async () => {
    list.mockRejectedValueOnce(new Error('boom'))
    const { result } = renderHook(() => useRepoOwnedCredentials(7))
    await waitFor(() => expect(result.current.error).toBe('boom'))

    list.mockResolvedValueOnce([credential({ id: 1 })])
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.error).toBe('')
    expect(result.current.owned).toHaveLength(1)
  })
})
