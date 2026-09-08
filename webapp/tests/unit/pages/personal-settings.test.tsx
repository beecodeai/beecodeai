import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  copy: vi.fn(),
  logout: vi.fn(),
  switchServer: vi.fn(),
}))

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({
    user: { displayName: 'boss', email: 'noreply@beecodeai.com' },
    logout: mocks.logout,
    switchServer: mocks.switchServer,
  }),
}))
vi.mock('@/services/agent-client', () => ({
  getServerUrl: () => 'https://server.example.com:9630/full/path',
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: mocks.copy, copied: false }),
}))

import { PersonalSettings } from '@/pages/personal-settings'

describe('Personal settings', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.copy.mockResolvedValue(undefined)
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

  it('keeps switch Server as the last action and preserves its confirmation', () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { container } = render(
      <MemoryRouter>
        <PersonalSettings />
      </MemoryRouter>,
    )
    const actions = Array.from(container.querySelectorAll('[role="button"]')).map((node) =>
      node.getAttribute('aria-label'),
    )
    expect(actions.at(-1)).toBe('更换 Server')

    fireEvent.click(screen.getByRole('button', { name: '更换 Server' }))
    expect(confirm).toHaveBeenCalledOnce()
    expect(mocks.switchServer).toHaveBeenCalledOnce()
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
