import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const USERS: HumanUser[] = [
  {
    id: 1,
    email: 'owner@example.test',
    displayName: 'Owner',
    status: 'active',
    isSuperAdmin: true,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 2,
    email: 'member@example.test',
    displayName: 'Member',
    status: 'active',
    isSuperAdmin: false,
    createdAt: 2,
    updatedAt: 2,
  },
]

const mocks = vi.hoisted(() => ({
  runtime: {
    user: null as HumanUser | null,
    logout: vi.fn(),
    refreshUser: vi.fn(),
  },
  list: vi.fn(),
  listAccountActions: vi.fn(),
  createInvite: vi.fn(),
  createPasswordReset: vi.fn(),
  revokeSessions: vi.fn(),
  revokeAccountAction: vi.fn(),
  disable: vi.fn(),
  setSuperAdmin: vi.fn(),
}))

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => mocks.runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    user: {
      list: mocks.list,
      listAccountActions: mocks.listAccountActions,
      createInvite: mocks.createInvite,
      createPasswordReset: mocks.createPasswordReset,
      revokeSessions: mocks.revokeSessions,
      revokeAccountAction: mocks.revokeAccountAction,
      disable: mocks.disable,
      setSuperAdmin: mocks.setSuperAdmin,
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
  useUserStore.setState({ users: USERS, loading: false, error: null })
})

function renderPage() {
  return render(
    <MemoryRouter>
      <AccountManagement />
    </MemoryRouter>,
  )
}

describe('Account management role gating', () => {
  it('hides governance actions from members while keeping invite and self revoke', async () => {
    mocks.runtime.user = { ...USERS[1] }
    renderPage()

    await waitFor(() => expect(screen.getByText('member@example.test')).toBeInTheDocument())
    expect(screen.queryByText('生成重置码')).not.toBeInTheDocument()
    expect(screen.queryByText('停用')).not.toBeInTheDocument()
    expect(screen.queryByText('设为超级管理员')).not.toBeInTheDocument()
    expect(screen.queryByText('取消超级管理员')).not.toBeInTheDocument()
    // 成员仍可邀请新用户，并只能撤销自己的登录。
    expect(screen.getByPlaceholderText('用户邮箱')).toBeInTheDocument()
    expect(screen.getAllByText('撤销全部登录')).toHaveLength(1)
  })

  it('shows roles and governance actions to superadmins', async () => {
    renderPage()

    await waitFor(() => expect(screen.getByText('member@example.test')).toBeInTheDocument())
    expect(screen.getAllByText('超级管理员')).toHaveLength(1)
    expect(screen.getAllByText('普通用户')).toHaveLength(1)
    expect(screen.getAllByText('生成重置码')).toHaveLength(2)
    // 不给「本人」停用按钮，但可以调整任何人的角色。
    expect(screen.getAllByText('停用')).toHaveLength(1)
    expect(screen.getAllByText('设为超级管理员')).toHaveLength(1)
    expect(screen.getAllByText('取消超级管理员')).toHaveLength(1)
  })

  it('confirms a role change through user/setSuperAdmin', async () => {
    renderPage()

    await waitFor(() => expect(screen.getByText('member@example.test')).toBeInTheDocument())
    screen.getAllByText('设为超级管理员')[0]?.click()
    await waitFor(() => expect(screen.getByText('确认')).toBeInTheDocument())
    screen.getByText('确认').click()

    await waitFor(() => expect(mocks.setSuperAdmin).toHaveBeenCalledWith(USERS[1]?.id, true))
  })
})
