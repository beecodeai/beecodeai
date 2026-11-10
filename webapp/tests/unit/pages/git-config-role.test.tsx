import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const config = vi.fn()
const updateConfig = vi.fn()
const testConnection = vi.fn()
const orgStatus = vi.fn()
const ensureOrg = vi.fn()
const runtime = { user: null as HumanUser | null }

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ gitea: { config, updateConfig, testConnection, orgStatus, ensureOrg } }),
}))

import { GitConfigPage } from '@/pages/git-config'
import { useGitConfigStore } from '@/services/git-config-store'

const SUPER: HumanUser = {
  id: 1,
  account: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}
const MEMBER: HumanUser = { ...SUPER, id: 2, account: 'member@example.test', isSuperAdmin: false }

beforeEach(() => {
  config.mockReset().mockResolvedValue({ items: [] })
  updateConfig.mockReset()
  testConnection.mockReset()
  orgStatus.mockReset().mockResolvedValue({
    orgName: 'beecodeai',
    state: 'ready',
    reason: null,
    code: null,
    detail: null,
    missing: [],
  })
  ensureOrg.mockReset()
  useGitConfigStore.getState().reset()
})

afterEach(() => {
  useGitConfigStore.getState().reset()
})

function renderPage() {
  return render(
    <MemoryRouter>
      <GitConfigPage />
    </MemoryRouter>,
  )
}

describe('Git config role gating', () => {
  it('denies members access to the whole page', () => {
    runtime.user = MEMBER
    renderPage()

    expect(screen.getByText('你没有权限查看Git 配置')).toBeInTheDocument()
    expect(config).not.toHaveBeenCalled()
  })

  it('loads and renders the config for superadmins', async () => {
    runtime.user = SUPER
    renderPage()

    await waitFor(() => expect(config).toHaveBeenCalled())
    expect(await screen.findByRole('button', { name: '连接测试' })).toBeInTheDocument()
  })
})
