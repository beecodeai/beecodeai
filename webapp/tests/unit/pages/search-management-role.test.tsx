import { render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SearchStatusResponse } from '@/lib/schemas/search-api'
import type { HumanUser } from '@/lib/sdk/modules/auth'

const status = vi.fn()
const config = vi.fn()
const rebuild = vi.fn()
const updateConfig = vi.fn()
const runtime = { user: null as HumanUser | null }

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ search: { status, config, rebuild, updateConfig } }),
}))

import { SearchManagementPage } from '@/pages/search-management'
import { useSearchManagementStore } from '@/services/search-management-store'

const SUPER: HumanUser = {
  id: 1,
  email: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}
const MEMBER: HumanUser = { ...SUPER, id: 2, email: 'member@example.test', isSuperAdmin: false }

function statusResponse(): SearchStatusResponse {
  return {
    state: 'normal',
    meilisearch: {
      available: true,
      version: '1.53.1',
      activeIndex: true,
      documentCount: 123,
      indexName: 'tasks',
      configError: null,
    },
    outbox: { pendingDocuments: 0, oldestPendingAt: null, failedDocuments: 0, lastError: null },
    rebuild: null,
    rebuildProgress: null,
  }
}

beforeEach(() => {
  status.mockReset().mockResolvedValue(statusResponse())
  config.mockReset().mockResolvedValue({ items: [] })
  useSearchManagementStore.getState().reset()
})

afterEach(() => {
  useSearchManagementStore.getState().reset()
})

function renderPage() {
  return render(
    <MemoryRouter>
      <SearchManagementPage />
    </MemoryRouter>,
  )
}

describe('Search management role gating', () => {
  it('denies members access to the whole search service page', () => {
    runtime.user = MEMBER
    renderPage()

    expect(screen.getByText('你没有权限查看搜索服务')).toBeInTheDocument()
    expect(status).not.toHaveBeenCalled()
    expect(config).not.toHaveBeenCalled()
    expect(screen.queryByText('搜索配置')).not.toBeInTheDocument()
  })

  it('loads and renders the remote config for superadmins', async () => {
    runtime.user = SUPER
    renderPage()

    await waitFor(() => expect(config).toHaveBeenCalled())
    expect(await screen.findByText('搜索配置')).toBeInTheDocument()
  })
})
