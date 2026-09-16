import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'

const list = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: { list: () => list() },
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
  autoMaterialize: false,
  files: [],
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
})

describe('useRepoOwnedCredentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('只返回归属当前 Repo 的凭证', async () => {
    list.mockResolvedValue([
      credential({ id: 1, name: 'A', repoId: 7 }),
      credential({ id: 2, name: 'B', repoId: 8 }),
      credential({ id: 3, name: 'C', repoId: null }),
    ])
    const { result } = renderHook(() => useRepoOwnedCredentials(7))
    await waitFor(() => expect(result.current.owned).toHaveLength(1))
    expect(result.current.owned[0]?.name).toBe('A')
  })

  it('加载失败给出错误，reload 后可恢复', async () => {
    list.mockRejectedValueOnce(new Error('boom'))
    const { result } = renderHook(() => useRepoOwnedCredentials(7))
    await waitFor(() => expect(result.current.error).toBe('boom'))

    list.mockResolvedValueOnce([credential({ id: 1, repoId: 7 })])
    await act(async () => {
      await result.current.reload()
    })
    expect(result.current.error).toBe('')
    expect(result.current.owned).toHaveLength(1)
  })
})
