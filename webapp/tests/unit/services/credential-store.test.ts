/**
 * credential-store 测试
 *
 * 覆盖两个投影的取数/失效契约（任务 43894 提案 §6.1.1）与所有写操作的写后同步。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialSummary, RepoCredentialSummary } from '@/lib/sdk/modules/credential.js'

const mocks = vi.hoisted(() => {
  const list = vi.fn()
  const create = vi.fn()
  const save = vi.fn()
  const remove = vi.fn()
  const createTemporary = vi.fn()
  const setAuto = vi.fn()
  const removeShare = vi.fn()
  const client = {
    credential: { list, create, save, delete: remove, createTemporary },
    repo: { setCredentialAutoMaterialize: setAuto, removeCredentialShare: removeShare },
  }
  return { list, create, save, remove, createTemporary, setAuto, removeShare, client }
})

vi.mock('@/services/agent-client', () => ({
  getClient: () => mocks.client,
}))

import { useCredentialStore } from '@/services/credential-store'

function cred(
  overrides: Partial<CredentialSummary> & { id: number; name: string },
): CredentialSummary {
  return {
    description: '',
    instructions: '',
    envConfigured: false,
    repoId: null,
    ownerRepoId: null,
    ownerRepoName: null,
    ownerUserId: null,
    ownerName: null,
    scope: 'personal',
    taskId: null,
    taskTitle: null,
    autoMaterialize: false,
    canManage: false,
    canDelete: false,
    frozen: false,
    files: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function repoCred(
  overrides: Partial<CredentialSummary> & { id: number; name: string },
): RepoCredentialSummary {
  return { ...cred(overrides), shared: false, ...overrides } as RepoCredentialSummary
}

const state = () => useCredentialStore.getState()

beforeEach(() => {
  vi.resetAllMocks()
  state().reset()
})

describe('credential-store 全局投影', () => {
  it('首次拉取后重复非 force 调用命中缓存，force 绕过', async () => {
    mocks.list.mockResolvedValue([cred({ id: 1, name: 'A' })])
    await state().fetchCredentials()
    expect(state().credentials).toHaveLength(1)
    expect(state().loaded).toBe(true)

    await state().fetchCredentials()
    expect(mocks.list).toHaveBeenCalledTimes(1)

    await state().fetchCredentials({ force: true })
    expect(mocks.list).toHaveBeenCalledTimes(2)
  })

  it('加载失败后重试不再命中缓存', async () => {
    mocks.list.mockRejectedValueOnce(new Error('boom'))
    await state().fetchCredentials()
    expect(state().error).toBe('boom')
    expect(state().loaded).toBe(true)

    mocks.list.mockResolvedValueOnce([cred({ id: 1, name: 'A' })])
    await state().fetchCredentials()
    expect(state().error).toBeNull()
    expect(state().credentials).toHaveLength(1)
    expect(mocks.list).toHaveBeenCalledTimes(2)
  })

  it('client 身份变化时清空投影与在途', async () => {
    mocks.list.mockResolvedValue([cred({ id: 1, name: 'A' })])
    await state().fetchCredentials()
    expect(state().credentials).toHaveLength(1)

    const previous = mocks.client
    mocks.client = { ...previous }
    mocks.list.mockResolvedValue([cred({ id: 2, name: 'B' })])
    await state().fetchCredentials({ force: true })
    expect(state().credentials.map((item) => item.id)).toEqual([2])
    mocks.client = previous
  })
})

describe('credential-store 写后同步', () => {
  it('createCredential：全局前插；repoId 非空时删除该库条目，个人凭证不动库投影', async () => {
    mocks.list.mockImplementation((params?: { repoId?: number }) =>
      Promise.resolve(
        params?.repoId === undefined
          ? [cred({ id: 10, name: 'existing' })]
          : [repoCred({ id: 5, name: 'old' })],
      ),
    )
    await state().fetchCredentials()
    await state().fetchRepoCredentials(7)
    expect(state().repoCredentials[7]?.items).toHaveLength(1)

    mocks.create.mockResolvedValueOnce(cred({ id: 1, name: 'A', repoId: 7, ownerRepoId: 7 }))
    await state().createCredential({ name: 'A', repoId: 7 })
    expect(state().credentials.map((item) => item.id)).toEqual([1, 10])
    expect(state().repoCredentials[7]).toBeUndefined()

    await state().fetchRepoCredentials(7)
    mocks.create.mockResolvedValueOnce(cred({ id: 2, name: 'P' }))
    await state().createCredential({ name: 'P' })
    expect(state().repoCredentials[7]).toBeDefined()
  })

  it('saveCredential：按 id 替换全局，并清整张库投影', async () => {
    mocks.list.mockImplementation((params?: { repoId?: number }) =>
      Promise.resolve(
        params?.repoId === undefined
          ? [cred({ id: 1, name: 'old' })]
          : [repoCred({ id: 1, name: 'old' })],
      ),
    )
    await state().fetchCredentials()
    await state().fetchRepoCredentials(7)

    mocks.save.mockResolvedValue({ ...cred({ id: 1, name: 'new' }), access: [] })
    await state().saveCredential({ id: 1, name: 'new' })
    expect(state().credentials.map((item) => item.name)).toEqual(['new'])
    expect(state().repoCredentials).toEqual({})
  })

  it('deleteCredential：全局与所有库条目一并移除', async () => {
    mocks.list.mockImplementation((params?: { repoId?: number }) =>
      Promise.resolve(
        params?.repoId === undefined
          ? [cred({ id: 1, name: 'A' }), cred({ id: 2, name: 'B' })]
          : [repoCred({ id: 1, name: 'A' }), repoCred({ id: 2, name: 'B' })],
      ),
    )
    await state().fetchCredentials()
    await state().fetchRepoCredentials(7)
    await state().fetchRepoCredentials(8)

    mocks.remove.mockResolvedValue({ deleted: true })
    await state().deleteCredential(1)
    expect(state().credentials.map((item) => item.id)).toEqual([2])
    expect(state().repoCredentials[7]?.items.map((item) => item.id)).toEqual([2])
    expect(state().repoCredentials[8]?.items.map((item) => item.id)).toEqual([2])
  })

  it('deleteCredential：使在途的强制刷新失效，不把已删项写回', async () => {
    mocks.list.mockResolvedValueOnce([cred({ id: 1, name: 'A' })])
    await state().fetchCredentials()

    let resolveList: (value: RepoCredentialSummary[] | CredentialSummary[]) => void = () =>
      undefined
    mocks.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve
        }),
    )
    mocks.createTemporary.mockResolvedValue({
      credentialId: 9,
      name: 'temp',
      sizeBytes: 1,
      createdAt: 1,
    })
    await state().createTemporaryCredential({
      taskId: 1,
      name: 'temp',
      content: 'x',
      contentEncoding: 'utf8',
    })

    mocks.remove.mockResolvedValue({ deleted: true })
    await state().deleteCredential(9)
    resolveList([cred({ id: 9, name: 'temp' }), cred({ id: 1, name: 'A' })])
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(state().credentials.some((item) => item.id === 9)).toBe(false)
  })
})

describe('credential-store 库维度投影', () => {
  it('始终重拉并保留 shared，同一 repoId 的并发请求去重', async () => {
    let resolveList: (value: RepoCredentialSummary[]) => void = () => undefined
    mocks.list.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveList = resolve
        }),
    )
    const first = state().fetchRepoCredentials(7)
    const second = state().fetchRepoCredentials(7)
    expect(mocks.list).toHaveBeenCalledTimes(1)
    resolveList([repoCred({ id: 5, name: 'shared', shared: true })])
    await Promise.all([first, second])
    expect(state().repoCredentials[7]?.items[0]?.shared).toBe(true)

    // 再次调用会真实重拉（不做 cache hit）
    mocks.list.mockResolvedValueOnce([repoCred({ id: 6, name: 'fresh' })])
    await state().fetchRepoCredentials(7)
    expect(mocks.list).toHaveBeenCalledTimes(2)
    expect(state().repoCredentials[7]?.items.map((item) => item.id)).toEqual([6])
  })

  it('setCredentialAutoMaterialize 就地 patch，removeCredentialShare 就地移除', async () => {
    mocks.list.mockResolvedValue([repoCred({ id: 5, name: 'A' })])
    await state().fetchRepoCredentials(7)

    mocks.setAuto.mockResolvedValue({ repoId: 7, credentialId: 5, enabled: true })
    await state().setCredentialAutoMaterialize({ repoId: 7, credentialId: 5, enabled: true })
    expect(state().repoCredentials[7]?.items[0]?.autoMaterialize).toBe(true)

    mocks.removeShare.mockResolvedValue({ repoId: 7, credentialId: 5, removed: true })
    await state().removeCredentialShare({ repoId: 7, credentialId: 5 })
    expect(state().repoCredentials[7]?.items).toHaveLength(0)
  })

  it('invalidateRepoCredentials 删除条目（不传则清整张）', async () => {
    mocks.list.mockResolvedValue([repoCred({ id: 5, name: 'A' })])
    await state().fetchRepoCredentials(7)
    await state().fetchRepoCredentials(8)
    state().invalidateRepoCredentials(7)
    expect(state().repoCredentials[7]).toBeUndefined()
    expect(state().repoCredentials[8]).toBeDefined()
    state().invalidateRepoCredentials()
    expect(state().repoCredentials).toEqual({})
  })
})

describe('credential-store 在途读失效', () => {
  it('删除后，写前发起的在途库读返回旧数据不写回，下一次 fetch 真实重拉', async () => {
    mocks.list.mockResolvedValueOnce([repoCred({ id: 5, name: 'A' })])
    await state().fetchRepoCredentials(7)

    let resolveStale: (value: RepoCredentialSummary[]) => void = () => undefined
    mocks.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve
        }),
    )
    const stale = state().fetchRepoCredentials(7)

    mocks.remove.mockResolvedValue({ deleted: true })
    await state().deleteCredential(9)

    mocks.list.mockResolvedValueOnce([repoCred({ id: 5, name: 'A' })])
    const fresh = state().fetchRepoCredentials(7)
    expect(mocks.list).toHaveBeenCalledTimes(3)

    resolveStale([repoCred({ id: 5, name: 'A' }), repoCred({ id: 9, name: 'DELETED' })])
    await Promise.all([stale, fresh])
    expect(state().repoCredentials[7]?.items.some((item) => item.id === 9)).toBe(false)
    expect(state().repoCredentials[7]?.items.map((item) => item.id)).toEqual([5])
  })

  it('createCredential 让在途全局读失效，不覆盖刚创建的项', async () => {
    mocks.list.mockResolvedValueOnce([cred({ id: 1, name: 'A' })])
    await state().fetchCredentials()

    let resolveStale: (value: CredentialSummary[]) => void = () => undefined
    mocks.list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveStale = resolve
        }),
    )
    const stale = state().fetchCredentials({ force: true })

    mocks.create.mockResolvedValue(cred({ id: 2, name: 'new' }))
    await state().createCredential({ name: 'new' })
    expect(state().credentials.map((item) => item.id)).toEqual([2, 1])

    resolveStale([cred({ id: 1, name: 'A' })])
    await stale
    expect(state().credentials.map((item) => item.id)).toEqual([2, 1])
  })
})
