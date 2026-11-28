import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const OWNER: HumanUser = {
  id: 1,
  account: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}
const MEMBER: HumanUser = {
  ...OWNER,
  id: 2,
  account: 'member@example.test',
  displayName: 'Member',
  isSuperAdmin: false,
}
const PLAIN: HumanUser = { ...MEMBER, id: 3, account: 'plain@example.test', displayName: 'Plain' }

const mocks = vi.hoisted(() => ({
  runtime: {
    user: null as HumanUser | null,
    logout: vi.fn(),
    refreshUser: vi.fn(),
  },
  listMemories: vi.fn(),
  listUsers: vi.fn(),
  createPasswordReset: vi.fn(),
  revokeSessions: vi.fn(),
  setSuperAdmin: vi.fn(),
  disable: vi.fn(),
}))

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => mocks.runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    memory: { list: mocks.listMemories },
    user: {
      list: mocks.listUsers,
      createPasswordReset: mocks.createPasswordReset,
      revokeSessions: mocks.revokeSessions,
      setSuperAdmin: mocks.setSuperAdmin,
      disable: mocks.disable,
    },
  }),
}))

import { AccountDetail } from '@/pages/account-detail'
import { useUserStore } from '@/services/user-store'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.runtime.user = { ...OWNER }
  mocks.listMemories.mockResolvedValue([])
  mocks.listUsers.mockResolvedValue([OWNER, MEMBER, PLAIN])
  useUserStore.setState({ users: [OWNER, MEMBER, PLAIN], loading: false, error: null })
})

function renderDetail(userId: number) {
  return render(
    <MemoryRouter initialEntries={[`/account/${userId}`]}>
      <Routes>
        <Route path="/account/:userId" element={<AccountDetail />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('用户详情', () => {
  it('shows public info without governance actions to ordinary members', async () => {
    mocks.runtime.user = { ...PLAIN }

    renderDetail(MEMBER.id)

    expect(await screen.findByText('Member')).toBeInTheDocument()
    expect(screen.getByText('member@example.test')).toBeInTheDocument()
    expect(screen.getByText('普通用户 · 正常')).toBeInTheDocument()
    expect(screen.queryByText('生成重置码')).not.toBeInTheDocument()
    expect(screen.queryByText('撤销全部登录')).not.toBeInTheDocument()
    expect(screen.queryByText('设为超级管理员')).not.toBeInTheDocument()
    expect(screen.queryByText('管理操作')).not.toBeInTheDocument()
    expect(screen.queryByText('账号操作')).not.toBeInTheDocument()
  })

  it('lets an ordinary member revoke their own sessions', async () => {
    mocks.runtime.user = { ...PLAIN }

    renderDetail(PLAIN.id)

    expect(await screen.findByText('本人', { exact: false })).toBeInTheDocument()
    expect(screen.getByText('账号操作')).toBeInTheDocument()
    expect(screen.queryByText('管理操作')).not.toBeInTheDocument()
    expect(screen.getByText('撤销全部登录')).toBeInTheDocument()
    expect(screen.queryByText('生成重置码')).not.toBeInTheDocument()
  })

  it('shows governance actions to superadmins and confirms a role change', async () => {
    renderDetail(MEMBER.id)

    expect(await screen.findByText('Member')).toBeInTheDocument()
    expect(screen.getByText('管理操作')).toBeInTheDocument()
    expect(screen.getByText('生成重置码')).toBeInTheDocument()
    expect(screen.getByText('停用')).toBeInTheDocument()
    expect(screen.getByText('撤销全部登录')).toBeInTheDocument()

    fireEvent.click(screen.getByText('设为超级管理员'))
    await waitFor(() => expect(screen.getByText('确认')).toBeInTheDocument())
    fireEvent.click(screen.getByText('确认'))

    await waitFor(() => expect(mocks.setSuperAdmin).toHaveBeenCalledWith(MEMBER.id, true))
  })

  it('shows the failure inside the confirm dialog and blocks closing while submitting', async () => {
    let fail: (cause: Error) => void = () => {}
    mocks.setSuperAdmin.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject
        }),
    )

    renderDetail(MEMBER.id)

    fireEvent.click(await screen.findByText('设为超级管理员'))
    fireEvent.click(await screen.findByText('确认'))

    // 提交中：两个按钮都禁用，弹层不能在这个状态下关掉。
    await waitFor(() => expect(screen.getByText('确认').closest('button')).toBeDisabled())
    expect(screen.getByText('取消').closest('button')).toBeDisabled()

    fail(new Error('网络时钟偏差过大'))

    // 失败信息要显示在弹层里：页面主体的 error 会被遮罩挡住，用户只会觉得点了没反应。
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('网络时钟偏差过大')
    expect(screen.getByText('确认')).toBeInTheDocument()
    expect(screen.getByText('取消').closest('button')).not.toBeDisabled()
  })

  it('generates a password reset code when asked', async () => {
    mocks.createPasswordReset.mockResolvedValue({
      resetCode: 'RESET-123',
      resetUrl: 'https://app.example.test/reset?code=RESET-123',
      expiresAt: Date.now() + 3_600_000,
    })

    renderDetail(MEMBER.id)

    fireEvent.click(await screen.findByText('生成重置码'))

    expect(await screen.findByText('RESET-123')).toBeInTheDocument()
    expect(mocks.createPasswordReset).toHaveBeenCalledWith(MEMBER.id)
  })
})
