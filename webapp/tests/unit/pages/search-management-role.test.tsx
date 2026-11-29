import { fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  account: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}
const MEMBER: HumanUser = { ...SUPER, id: 2, account: 'member@example.test', isSuperAdmin: false }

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

  it('asks for confirmation before rebuilding the index', async () => {
    runtime.user = SUPER
    rebuild.mockResolvedValue(undefined)
    renderPage()
    await screen.findByText('搜索配置')

    fireEvent.click(screen.getByRole('button', { name: '重建索引' }))
    expect(await screen.findByRole('heading', { name: '重建搜索索引？' })).toBeInTheDocument()
    expect(rebuild).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: '重建' }))
    await waitFor(() => expect(rebuild).toHaveBeenCalledTimes(1))
  })
})

describe('Search management unavailable copy', () => {
  function respond(
    overrides: Partial<SearchStatusResponse['meilisearch']>,
    state: SearchStatusResponse['state'] = 'unavailable',
  ): void {
    const base = statusResponse()
    status.mockResolvedValue({
      ...base,
      state,
      meilisearch: { ...base.meilisearch, ...overrides },
    })
  }

  it('shows a neutral missing-index state when Meilisearch is reachable without an index', async () => {
    runtime.user = SUPER
    respond({ activeIndex: false, documentCount: 0 })
    renderPage()

    expect(await screen.findByRole('heading', { name: '索引尚未建立' })).toBeInTheDocument()
    expect(screen.getByText('尚未建立')).toBeInTheDocument()
    expect(screen.getByText('1.53.1')).toBeInTheDocument()
    expect(screen.getByText('0 篇')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '不可用' })).not.toBeInTheDocument()
  })

  it('shows missing configuration as an unconfigured state, not a fault', async () => {
    runtime.user = SUPER
    respond({
      available: false,
      version: null,
      activeIndex: false,
      documentCount: 0,
      configError: 'missing',
    })
    renderPage()

    expect(await screen.findByRole('heading', { name: '未配置' })).toBeInTheDocument()
    expect(screen.getAllByText('未配置').length).toBeGreaterThan(1)
    expect(screen.getByText('未知')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '不可用' })).not.toBeInTheDocument()
  })

  it('shows an invalid index configuration as a configuration error', async () => {
    runtime.user = SUPER
    respond({
      available: false,
      version: null,
      activeIndex: false,
      documentCount: 0,
      configError: 'invalid',
    })
    renderPage()

    expect(await screen.findByRole('heading', { name: '配置有误' })).toBeInTheDocument()
    expect(screen.getAllByText('配置有误').length).toBeGreaterThan(1)
    expect(screen.getByText('未知')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: '不可用' })).not.toBeInTheDocument()
  })

  it('keeps the outage copy for a real connection failure', async () => {
    runtime.user = SUPER
    respond({
      available: false,
      version: null,
      activeIndex: false,
      documentCount: 0,
      configError: null,
    })
    renderPage()

    expect(await screen.findByRole('heading', { name: '不可用' })).toBeInTheDocument()
    expect(screen.getByText('无法连接搜索服务；任务和事件仍可正常使用。')).toBeInTheDocument()
    expect(screen.getByText('不可达')).toBeInTheDocument()
    expect(screen.getByText('未知')).toBeInTheDocument()
    expect(screen.getByText('—')).toBeInTheDocument()
  })
})
