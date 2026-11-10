import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  copy: vi.fn(),
  logout: vi.fn(),
  changeServer: vi.fn(),
  switchServer: vi.fn(),
  isTauri: vi.fn(),
}))

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({
    user: { displayName: 'boss', account: 'noreply@beecodeai.com' },
    logout: mocks.logout,
    changeServer: mocks.changeServer,
    switchServer: mocks.switchServer,
  }),
}))
vi.mock('@/services/agent-client', () => ({
  getServerUrl: () => 'https://server.example.com:9630/full/path',
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mocks.copy, copied: false }),
}))
vi.mock('@/utils/platform', () => ({ isTauri: mocks.isTauri }))

import { PersonalSettings } from '@/pages/personal-settings'

describe('Personal settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.copy.mockResolvedValue(undefined)
    mocks.changeServer.mockResolvedValue(undefined)
    mocks.isTauri.mockReturnValue(false)
  })

  it('shows plain identity facts, the complete Server URL, and copies the original value', () => {
    render(
      <MemoryRouter>
        <PersonalSettings />
      </MemoryRouter>,
    )

    expect(screen.getByText('boss')).toBeInTheDocument()
    expect(screen.getByText('noreply@beecodeai.com')).toBeInTheDocument()
    expect(screen.getByText('https://server.example.com:9630/full/path')).toBeInTheDocument()
    expect(screen.queryByRole('img')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(mocks.copy).toHaveBeenCalledWith('https://server.example.com:9630/full/path')
  })

  it('keeps switch Server as the last action without a redundant confirmation', () => {
    const confirm = vi.spyOn(window, 'confirm')
    const { container } = render(
      <MemoryRouter>
        <PersonalSettings />
      </MemoryRouter>,
    )
    const actions = Array.from(container.querySelectorAll('[role="button"]')).map((node) =>
      node.getAttribute('aria-label'),
    )
    expect(actions.at(-1)).toBe('更换服务器')

    fireEvent.click(screen.getByRole('button', { name: '更换服务器' }))
    expect(confirm).not.toHaveBeenCalled()
    expect(mocks.changeServer).toHaveBeenCalledOnce()
  })

  it('hides the change Server action on desktop, where it lives on the local page', () => {
    mocks.isTauri.mockReturnValue(true)
    render(
      <MemoryRouter>
        <PersonalSettings />
      </MemoryRouter>,
    )

    expect(screen.queryByRole('button', { name: '更换服务器' })).not.toBeInTheDocument()
  })

  it('opens the existing password page and logs out directly', () => {
    render(
      <MemoryRouter initialEntries={['/settings']}>
        <Routes>
          <Route path="/settings" element={<PersonalSettings />} />
          <Route path="/account/change-password" element={<h1>Password page</h1>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '退出登录' }))
    expect(mocks.logout).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: '修改密码' }))
    expect(screen.getByRole('heading', { name: 'Password page' })).toBeInTheDocument()
  })
})
