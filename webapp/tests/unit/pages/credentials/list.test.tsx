/**
 * CredentialsList 测试
 *
 * 覆盖：删除后列表立即移除（本次截图缺陷）；按 scope/归属分组。
 */
import { act, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { CredentialSummary } from '@/lib/sdk/modules/credential.js'

const mocks = vi.hoisted(() => {
  const list = vi.fn()
  const remove = vi.fn()
  const client = { credential: { list, delete: remove } }
  return { list, remove, client }
})

vi.mock('@/services/agent-client', () => ({ getClient: () => mocks.client }))

import { CredentialsList } from '@/pages/credentials/list'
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
    canDelete: true,
    frozen: false,
    files: [],
    createdAt: 0,
    updatedAt: 0,
    ...overrides,
  }
}

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/credentials']}>
      <CredentialsList />
    </MemoryRouter>,
  )
}

describe('CredentialsList', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    useCredentialStore.getState().reset()
  })

  it('删除后列表立即移除该行', async () => {
    mocks.list.mockResolvedValue([cred({ id: 1, name: 'A' }), cred({ id: 2, name: 'B' })])
    renderPage()
    expect(await screen.findByText('A')).toBeInTheDocument()

    mocks.remove.mockResolvedValue({ deleted: true })
    await act(async () => {
      await useCredentialStore.getState().deleteCredential(1)
    })
    expect(screen.queryByText('A')).not.toBeInTheDocument()
    expect(screen.getByText('B')).toBeInTheDocument()
  })

  it('按 scope 与归属分组：个人 / 代码库 / 临时凭证', async () => {
    mocks.list.mockResolvedValue([
      cred({ id: 1, name: '个人A' }),
      cred({ id: 2, name: '库B', scope: 'repo', ownerRepoId: 7, ownerRepoName: 'example' }),
      cred({ id: 3, name: '任务C', scope: 'task', taskId: 9, taskTitle: '修复' }),
    ])
    renderPage()
    expect(await screen.findByText('我的（个人）')).toBeInTheDocument()
    expect(screen.getByText('临时凭证')).toBeInTheDocument()
    expect(screen.getByText('example')).toBeInTheDocument()
    expect(screen.getByText('修复')).toBeInTheDocument()
  })
})
