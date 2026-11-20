import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ProgramTokenDetail } from '@/pages/program-tokens/detail'
import { ProgramTokensList } from '@/pages/program-tokens/list'

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  reveal: vi.fn(),
  revoke: vi.fn(),
  toastError: vi.fn(),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ programToken: mocks }),
}))
vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }))

function LocationDisplay() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

const ITEM = { id: 7, name: 'GitHub 消息轮询', lastUsedAt: null, createdAt: 1 }

function renderList() {
  return render(
    <MemoryRouter initialEntries={['/program-tokens']}>
      <Routes>
        <Route path="/program-tokens" element={<ProgramTokensList />} />
      </Routes>
      <LocationDisplay />
    </MemoryRouter>,
  )
}

function renderDetail() {
  return render(
    <MemoryRouter initialEntries={['/program-tokens/7']}>
      <Routes>
        <Route path="/program-tokens/:id" element={<ProgramTokenDetail />} />
        <Route path="/program-tokens" element={<div>列表页</div>} />
      </Routes>
      <LocationDisplay />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.list.mockResolvedValue([ITEM])
})

describe('程序令牌列表页', () => {
  it('列出令牌名与最近使用状态', async () => {
    renderList()
    expect(await screen.findByText('GitHub 消息轮询')).toBeInTheDocument()
    expect(screen.getByText('从未使用')).toBeInTheDocument()
  })

  it('没有令牌时给出空态', async () => {
    mocks.list.mockResolvedValue([])
    renderList()
    expect(await screen.findByText('还没有程序令牌')).toBeInTheDocument()
  })

  it('新建后跳到详情页', async () => {
    mocks.create.mockResolvedValue({ id: 9, name: 'CI 回写', token: 'bcpt.9.x', createdAt: 1 })
    renderList()
    await screen.findByText('GitHub 消息轮询')
    fireEvent.click(screen.getByRole('button', { name: '新建程序令牌' }))
    fireEvent.change(screen.getByPlaceholderText('例如：GitHub 消息轮询'), {
      target: { value: 'CI 回写' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    await waitFor(() => expect(mocks.create).toHaveBeenCalledWith({ name: 'CI 回写' }))
    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe('/program-tokens/9'),
    )
  })

  it('创建失败时在弹窗内显示错误并保留输入', async () => {
    mocks.create.mockRejectedValue(new Error('同名程序令牌已存在'))
    renderList()
    await screen.findByText('GitHub 消息轮询')
    fireEvent.click(screen.getByRole('button', { name: '新建程序令牌' }))
    const input = screen.getByPlaceholderText('例如：GitHub 消息轮询')
    fireEvent.change(input, { target: { value: 'CI 回写' } })
    fireEvent.click(screen.getByRole('button', { name: '创建' }))
    expect(await screen.findByText('同名程序令牌已存在')).toBeInTheDocument()
    expect(input).toHaveValue('CI 回写')
    expect(screen.getByTestId('location').textContent).toBe('/program-tokens')
  })

  it('取消后重新打开会清空输入', async () => {
    renderList()
    await screen.findByText('GitHub 消息轮询')
    fireEvent.click(screen.getByRole('button', { name: '新建程序令牌' }))
    fireEvent.change(screen.getByPlaceholderText('例如：GitHub 消息轮询'), {
      target: { value: 'CI 回写' },
    })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    await waitFor(() => expect(screen.queryByPlaceholderText('例如：GitHub 消息轮询')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '新建程序令牌' }))
    expect(screen.getByPlaceholderText('例如：GitHub 消息轮询')).toHaveValue('')
  })
})

describe('程序令牌详情页', () => {
  it('默认掩码，查看令牌后显示明文', async () => {
    mocks.reveal.mockResolvedValue({ id: 7, name: 'GitHub 消息轮询', token: 'bcpt.7.plain' })
    renderDetail()
    expect(await screen.findByText('GitHub 消息轮询')).toBeInTheDocument()
    expect(screen.queryByText('bcpt.7.plain')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '查看令牌' }))
    expect(await screen.findByText('bcpt.7.plain')).toBeInTheDocument()
    expect(mocks.reveal).toHaveBeenCalledWith({ id: 7 })
  })

  it('删除确认后调用 revoke 并回列表', async () => {
    mocks.revoke.mockResolvedValue({ id: 7, revokedAt: 2 })
    renderDetail()
    await screen.findByText('GitHub 消息轮询')
    fireEvent.click(screen.getByRole('button', { name: '删除程序令牌' }))
    fireEvent.click(await screen.findByRole('button', { name: '删除程序令牌' }))
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith({ id: 7 }))
    expect(await screen.findByText('列表页')).toBeInTheDocument()
  })
})
