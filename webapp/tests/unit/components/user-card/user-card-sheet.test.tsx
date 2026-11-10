import { act, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it } from 'vitest'
import { UserCardSheet } from '@/components/user-card/user-card-sheet'
import { useUserCardStore } from '@/components/user-card/user-card-store'
import { useUserStore } from '@/services/user-store'

const baseUser = {
  id: 9,
  account: 'zhangsan@example.com',
  displayName: '张三',
  status: 'active' as const,
  isSuperAdmin: false,
  createdAt: 0,
  updatedAt: 0,
}

function open(userId: number) {
  act(() => useUserCardStore.getState().open(userId))
}

describe('UserCardSheet', () => {
  beforeEach(() => {
    useUserCardStore.getState().close()
    useUserStore.setState({ users: [], loading: false, error: null })
  })

  it('关闭时不渲染任何内容', () => {
    useUserStore.setState({ users: [baseUser] })
    render(
      <MemoryRouter>
        <UserCardSheet />
      </MemoryRouter>,
    )
    expect(screen.queryByText('张三')).not.toBeInTheDocument()
  })

  it('展示显示名、账号与超级管理员徽标', async () => {
    useUserStore.setState({ users: [{ ...baseUser, isSuperAdmin: true }] })
    render(
      <MemoryRouter>
        <UserCardSheet />
      </MemoryRouter>,
    )

    open(9)

    expect(await screen.findByText('张三')).toBeInTheDocument()
    expect(screen.getByText('zhangsan@example.com')).toBeInTheDocument()
    expect(screen.getByText('超级管理员')).toBeInTheDocument()
  })

  it('普通用户不显示角色行与停用状态', async () => {
    useUserStore.setState({ users: [baseUser] })
    render(
      <MemoryRouter>
        <UserCardSheet />
      </MemoryRouter>,
    )

    open(9)

    expect(await screen.findByText('张三')).toBeInTheDocument()
    expect(screen.queryByText('超级管理员')).not.toBeInTheDocument()
    expect(screen.queryByText('已停用')).not.toBeInTheDocument()
  })

  it('停用用户显示已停用', async () => {
    useUserStore.setState({ users: [{ ...baseUser, status: 'disabled' }] })
    render(
      <MemoryRouter>
        <UserCardSheet />
      </MemoryRouter>,
    )

    open(9)

    expect(await screen.findByText('已停用')).toBeInTheDocument()
  })

  it('store 已有数据但用户不存在时显示用户不存在', async () => {
    useUserStore.setState({ users: [{ ...baseUser, id: 10 }] })
    render(
      <MemoryRouter>
        <UserCardSheet />
      </MemoryRouter>,
    )

    open(9)

    expect(await screen.findByText('用户不存在')).toBeInTheDocument()
  })

  it('加载失败时给出可重试的失败态', async () => {
    useUserStore.setState({ users: [], loading: false, error: 'boom' })
    render(
      <MemoryRouter>
        <UserCardSheet />
      </MemoryRouter>,
    )

    open(9)

    expect(await screen.findByText('用户资料加载失败')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
  })
})
