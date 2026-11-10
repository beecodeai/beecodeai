import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const USERS: HumanUser[] = [
  {
    id: 1,
    account: 'owner@example.test',
    displayName: 'Owner',
    status: 'active',
    isSuperAdmin: true,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 2,
    account: 'member@example.test',
    displayName: 'Member',
    status: 'active',
    isSuperAdmin: false,
    createdAt: 2,
    updatedAt: 2,
  },
]

const mocks = vi.hoisted(() => ({
  runtime: { user: null as HumanUser | null },
  list: vi.fn(),
  listAccountActions: vi.fn(),
  createInvite: vi.fn(),
  revokeAccountAction: vi.fn(),
}))

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => mocks.runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    user: {
      list: mocks.list,
      listAccountActions: mocks.listAccountActions,
      createInvite: mocks.createInvite,
      revokeAccountAction: mocks.revokeAccountAction,
    },
  }),
}))

import { AccountManagement } from '@/pages/account-management'
import { useUserStore } from '@/services/user-store'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.runtime.user = { ...USERS[0] }
  mocks.list.mockResolvedValue(USERS)
  mocks.listAccountActions.mockResolvedValue({ items: [] })
  mocks.createInvite.mockResolvedValue({
    inviteCode: 'INVITE-123',
    inviteUrl: 'https://app.example.test/invite?code=INVITE-123',
    expiresAt: Date.now() + 3_600_000,
  })
  useUserStore.setState({ users: USERS, loading: false, error: null })
})

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/account']}>
      <Routes>
        <Route path="/account" element={<AccountManagement />} />
        <Route path="/account/:userId" element={<h1>User detail</h1>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('用户列表', () => {
  it('shows the invite form and one clickable row per user', async () => {
    mocks.runtime.user = { ...USERS[1] }
    renderPage()

    await waitFor(() => expect(screen.getByText('member@example.test')).toBeInTheDocument())
    expect(screen.getByPlaceholderText('用户名或邮箱')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看用户 Owner' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '查看用户 Member' })).toBeInTheDocument()
    // 行内不再放治理按钮。
    expect(screen.queryByText('生成重置码')).not.toBeInTheDocument()
    expect(screen.queryByText('停用')).not.toBeInTheDocument()
    expect(screen.queryByText('设为超级管理员')).not.toBeInTheDocument()
    // 没有账号操作时不渲染「最近账号操作」区块，避免空标题。
    expect(screen.queryByText('最近账号操作')).not.toBeInTheDocument()
  })

  it('disables the invite button until a non-blank account is entered', async () => {
    renderPage()

    const inviteButton = await screen.findByRole('button', { name: '邀请' })
    expect(inviteButton).toBeDisabled()

    const input = screen.getByPlaceholderText('用户名或邮箱')
    fireEvent.change(input, { target: { value: '   ' } })
    expect(inviteButton).toBeDisabled()

    fireEvent.change(input, { target: { value: 'new@example.test' } })
    expect(inviteButton).toBeEnabled()

    fireEvent.click(inviteButton)
    await waitFor(() => expect(mocks.createInvite).toHaveBeenCalledWith('new@example.test'))
  })

  it('navigates to the user detail page', async () => {
    renderPage()

    fireEvent.click(await screen.findByRole('button', { name: '查看用户 Member' }))
    expect(await screen.findByRole('heading', { name: 'User detail' })).toBeInTheDocument()
  })

  it('revokes a pending invite', async () => {
    mocks.listAccountActions.mockResolvedValue({
      items: [
        {
          id: 9,
          account: 'invitee@example.test',
          actionType: 'invite',
          status: 'pending',
          createdAt: 1,
          expiresAt: 2,
          usedAt: null,
          revokedAt: null,
        },
      ],
    })
    mocks.revokeAccountAction.mockResolvedValue(undefined)

    renderPage()

    expect(await screen.findByText('最近账号操作')).toBeInTheDocument()
    fireEvent.click(await screen.findByRole('button', { name: '撤销' }))
    await waitFor(() => expect(mocks.revokeAccountAction).toHaveBeenCalledWith(9))
  })
})
