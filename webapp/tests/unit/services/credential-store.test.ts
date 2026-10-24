/**
 * credential-store 测试
 *
 * 覆盖单一投影（credential/list）的取数/失效契约与写后同步；
 * 凭证不再归属代码库，没有库维度投影，也没有 repo 凭证共享接口。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'

const mocks = vi.hoisted(() => {
  const list = vi.fn()
  const create = vi.fn()
  const update = vi.fn()
  const remove = vi.fn()
  const createTemporary = vi.fn()
  const client = { credential: { list, create, update, delete: remove, createTemporary } }
  return { list, create, update, remove, createTemporary, client }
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
    scope: 'personal',
    teamId: null,
    teamName: null,
    ownerUserId: null,
    ownerName: null,
    taskId: null,
    taskTitle: null,
    autoMaterialize: false,
    taskCount: 0,
    canManage: false,
    canReveal: false,
    canDelete: false,
    frozen: false,
    deleted: false,
    files: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

const state = () => useCredentialStore.getState()

beforeEach(() => {
  vi.resetAllMocks()
  state().reset()
})

describe('credential-store 取数', () => {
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
    const next = { credential: mocks.client.credential }
    Object.assign(mocks, { client: next })
    mocks.list.mockResolvedValue([cred({ id: 2, name: 'B' })])
    await state().fetchCredentials({ force: true })
    expect(state().credentials.map((item) => item.id)).toEqual([2])
    Object.assign(mocks, { client: previous })
  })

  it('refreshCredentials 失效在途读并强制重拉（taskCount 变化）', async () => {
    mocks.list.mockResolvedValueOnce([cred({ id: 1, name: 'A', taskCount: 0 })])
    await state().fetchCredentials()
    mocks.list.mockResolvedValueOnce([cred({ id: 1, name: 'A', taskCount: 2 })])
    await state().refreshCredentials()
    expect(mocks.list).toHaveBeenCalledTimes(2)
    expect(state().credentials[0]?.taskCount).toBe(2)
  })
})

describe('credential-store 写后同步', () => {
  it('createCredential：全局前插，并让在途全局读失效', async () => {
    mocks.list.mockResolvedValueOnce([cred({ id: 10, name: 'existing' })])
    await state().fetchCredentials()

    mocks.create.mockResolvedValueOnce(cred({ id: 1, name: 'A', scope: 'team', teamId: 7 }))
    await state().createCredential({ name: 'A', scope: 'team', teamId: 7 })
    expect(state().credentials.map((item) => item.id)).toEqual([1, 10])
  })

  it('updateCredential：按 id 替换全局投影', async () => {
    mocks.list.mockResolvedValue([cred({ id: 1, name: 'old' })])
    await state().fetchCredentials()

    mocks.update.mockResolvedValue(cred({ id: 1, name: 'new', autoMaterialize: true }))
    await state().updateCredential({ id: 1, name: 'new', autoMaterialize: true })
    expect(state().credentials.map((item) => item.name)).toEqual(['new'])
    expect(state().credentials[0]?.autoMaterialize).toBe(true)
  })

  it('deleteCredential：软删后重拉列表（超管仍能看到已删除行）', async () => {
    mocks.list.mockResolvedValueOnce([cred({ id: 1, name: 'A' }), cred({ id: 2, name: 'B' })])
    await state().fetchCredentials()

    mocks.remove.mockResolvedValue({ deleted: true })
    mocks.list.mockResolvedValueOnce([cred({ id: 2, name: 'B' })])
    await state().deleteCredential(1)
    expect(mocks.remove).toHaveBeenCalledWith({ id: 1, purgeDeleted: undefined })
    expect(state().credentials.map((item) => item.id)).toEqual([2])
  })

  it('deleteCredential purgeDeleted 透传并重拉', async () => {
    mocks.list.mockResolvedValueOnce([cred({ id: 1, name: 'A', deleted: true })])
    await state().fetchCredentials()

    mocks.remove.mockResolvedValue({ deleted: true, removedFromTasks: 2 })
    mocks.list.mockResolvedValueOnce([])
    await state().deleteCredential(1, { purgeDeleted: true })
    expect(mocks.remove).toHaveBeenCalledWith({ id: 1, purgeDeleted: true })
    expect(state().credentials).toEqual([])
  })

  it('createTemporaryCredential：返回值照旧，后台强制刷新', async () => {
    mocks.list.mockResolvedValue([cred({ id: 9, name: 'temp' })])
    mocks.createTemporary.mockResolvedValue({
      credentialId: 9,
      name: 'temp',
      sizeBytes: 1,
      createdAt: 1,
    })
    const result = await state().createTemporaryCredential({
      taskId: 1,
      name: 'temp',
      content: 'x',
      contentEncoding: 'utf8',
    })
    expect(result.credentialId).toBe(9)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(mocks.list).toHaveBeenCalled()
    expect(state().credentials.some((item) => item.id === 9)).toBe(true)
  })
})
