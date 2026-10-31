import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  openGiteaSso: vi.fn(),
  toastError: vi.fn(),
  isSuperAdmin: true,
}))

vi.mock('sonner', () => ({ toast: { error: mocks.toastError, success: vi.fn() } }))
vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 1, isSuperAdmin: mocks.isSuperAdmin } }),
}))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ memory: { list: vi.fn().mockResolvedValue([]) } }),
  getServerUrl: () => 'http://server.test',
  onStatus: () => () => {},
}))
vi.mock('@/utils/open-gitea-sso', () => ({ openGiteaSso: mocks.openGiteaSso }))

import { Profile } from '@/pages/profile'
import { useServerFeaturesStore } from '@/services/server-features-store'

function renderProfile() {
  return render(
    <MemoryRouter initialEntries={['/home']}>
      <Routes>
        <Route path="/home" element={<Profile active />} />
        <Route path="/git-config" element={<div>Git config page</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.isSuperAdmin = true
  useServerFeaturesStore.setState({ giteaEnabled: true })
})

describe('Profile Gitea entry', () => {
  it('hides the entry when the deployment has no Gitea', () => {
    useServerFeaturesStore.setState({ giteaEnabled: false })
    renderProfile()

    expect(screen.queryByRole('button', { name: '内置 Gitea' })).not.toBeInTheDocument()
  })

  it('opens Gitea SSO when clicked', async () => {
    mocks.openGiteaSso.mockResolvedValue('opened')
    renderProfile()

    fireEvent.click(screen.getByRole('button', { name: '内置 Gitea' }))

    await waitFor(() => expect(mocks.openGiteaSso).toHaveBeenCalledOnce())
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it('sends superadmin to Git config when Gitea is not configured', async () => {
    mocks.openGiteaSso.mockResolvedValue('not-configured')
    renderProfile()

    fireEvent.click(screen.getByRole('button', { name: '内置 Gitea' }))

    expect(await screen.findByText('Git config page')).toBeInTheDocument()
    expect(mocks.toastError).toHaveBeenCalledWith('请先完成 Gitea 配置')
  })

  it('tells non-superadmin to contact the administrator when not configured', async () => {
    mocks.isSuperAdmin = false
    mocks.openGiteaSso.mockResolvedValue('not-configured')
    renderProfile()

    fireEvent.click(screen.getByRole('button', { name: '内置 Gitea' }))

    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith('Gitea 尚未配置，请联系管理员'),
    )
    expect(screen.queryByText('Git config page')).not.toBeInTheDocument()
  })
})
