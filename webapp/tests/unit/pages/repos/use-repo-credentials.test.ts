import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'

const list = vi.fn()
const update = vi.fn()
const toastError = vi.fn()

vi.mock('sonner', () => ({
  toast: { error: (...args: unknown[]) => toastError(...args) },
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    credential: {
      list: () => list(),
      update: (params: unknown) => update(params),
    },
  }),
}))

import { useRepoOwnedCredentials } from '@/pages/repos/use-repo-credentials'

const credential = (autoMaterialize: boolean): CredentialSummary => ({
  id: 1,
  name: 'Cred',
  description: '',
  instructions: '',
  envConfigured: false,
  repoId: 7,
  autoMaterialize,
  files: [],
  createdAt: 1,
  updatedAt: 1,
})

describe('useRepoOwnedCredentials', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('只在成功后更新本地开关；失败时提示并保持原值', async () => {
    list.mockResolvedValue([credential(false)])
    update.mockRejectedValueOnce(new Error('boom'))
    const { result } = renderHook(() => useRepoOwnedCredentials(7))
    await waitFor(() => expect(result.current.owned).toHaveLength(1))

    await act(async () => {
      await result.current.toggleAutoMaterialize(1, true)
    })
    expect(toastError).toHaveBeenCalledWith('boom')
    expect(result.current.owned[0]?.autoMaterialize).toBe(false)

    update.mockResolvedValueOnce(credential(true))
    await act(async () => {
      await result.current.toggleAutoMaterialize(1, true)
    })
    expect(result.current.owned[0]?.autoMaterialize).toBe(true)
  })
})
