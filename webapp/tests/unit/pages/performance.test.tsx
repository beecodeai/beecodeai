import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PerformanceSummary } from '@/lib/sdk/modules/model-performance'

const summary = vi.fn()
const list = vi.fn()
const listComputers = vi.fn()
const listProviders = vi.fn()
const generate = vi.fn()
const ccusageStatus = vi.fn()
const ccusageInstall = vi.fn()

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 7 } }),
}))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    computer: { list: listComputers },
    modelPerformance: { summary, list },
    modelProvider: { list: listProviders },
    usage: { generate, ccusageStatus, ccusageInstall },
  }),
}))

import { PerformancePage } from '@/pages/performance'
import { useComputerStore } from '@/services/computer-store'
import { useModelPerformanceStore } from '@/services/model-performance-store'
import { useProviderStore } from '@/services/provider-store'
import { useUsageStore } from '@/services/usage-store'

function computer(id: number, name: string, ownerUserId: number, lastSeenAt: number) {
  return {
    id,
    name,
    ownerUserId,
    lastSeenAt,
    reachability: 'online' as const,
    deletedAt: null,
    createdAt: id,
    updatedAt: id,
  }
}

function summaryFixture(): PerformanceSummary {
  return {
    since: 0,
    until: 1,
    timezone: 'UTC',
    totals: {
      requests: 0,
      completed: 0,
      successRate: null,
      cancelled: 0,
      dropped: 0,
      observeFailures: 0,
      otherRequests: 0,
    },
    firstModelEvent: { p50: null, p95: null, p99: null, sampleCount: 0 },
    outputSpeed: { tokensPerSecond: null, sampleCount: 0 },
    traffic: {
      requestBytes: 0,
      responseBytes: 0,
      requestHeaderBytes: 0,
      responseHeaderBytes: 0,
      averageRequestBytes: null,
    },
    compression: {},
    byModel: [],
    byRuntime: [],
    byProxy: [],
    problemBreakdown: [],
    trend: [],
  }
}

const mineOld = computer(1, 'Mine-old', 7, 10)
const mineNew = computer(2, 'Mine-new', 7, 20)
const teammate = computer(3, 'Teammate', 8, 999)

beforeEach(() => {
  summary.mockReset()
  list.mockReset()
  listComputers.mockReset().mockResolvedValue([])
  listProviders.mockReset().mockResolvedValue([])
  generate.mockReset().mockReturnValue(new Promise(() => {}))
  ccusageStatus.mockReset().mockResolvedValue({
    installable: true,
    available: true,
    installing: false,
  })
  ccusageInstall.mockReset().mockResolvedValue({ installing: true })
  useComputerStore.getState().reset()
  useModelPerformanceStore.getState().reset()
  useUsageStore.getState().reset()
  useProviderStore.setState({ providers: [], loading: false, error: null })
})

afterEach(() => {
  useComputerStore.getState().reset()
  useModelPerformanceStore.getState().reset()
  useUsageStore.getState().reset()
  useProviderStore.setState({ providers: [], loading: false, error: null })
})

function renderPage() {
  return render(
    <MemoryRouter>
      <PerformancePage />
    </MemoryRouter>,
  )
}

async function openSpeedTab() {
  await waitFor(() => expect(screen.getByRole('button', { name: '模型速度' })).toBeInTheDocument())
  await act(async () => {
    screen.getByRole('button', { name: '模型速度' }).click()
  })
}

describe('PerformancePage 个人视角', () => {
  it('does not auto-select when I have multiple Computers and only lists my Computers', async () => {
    useComputerStore.setState({
      computers: [mineOld, mineNew, teammate],
      loaded: true,
      loading: false,
      error: null,
    })

    await act(async () => {
      renderPage()
    })

    expect(screen.getByText('请选择电脑')).toBeInTheDocument()
    expect(useModelPerformanceStore.getState().computerId).toBe(0)
    expect(summary).not.toHaveBeenCalled()
    // PickerModal 始终渲染候选项，可直接断言同事的电脑不在候选中
    expect(screen.getAllByText('Mine-new').length).toBeGreaterThan(0)
    expect(screen.queryByText('Teammate')).not.toBeInTheDocument()
  })

  it('auto-selects when I have exactly one Computer and loads the speed tab on demand', async () => {
    summary.mockReturnValue(new Promise(() => {}))
    list.mockResolvedValue({ items: [], total: 0 })
    useComputerStore.setState({
      computers: [mineOld, teammate],
      loaded: true,
      loading: false,
      error: null,
    })

    renderPage()

    await waitFor(() => expect(useModelPerformanceStore.getState().computerId).toBe(1))
    await openSpeedTab()
    await waitFor(() =>
      expect(summary).toHaveBeenCalledWith(expect.objectContaining({ computerId: 1 })),
    )
  })

  it('shows the add-Computer empty state when I have none', async () => {
    useComputerStore.setState({
      computers: [teammate],
      loaded: true,
      loading: false,
      error: null,
    })

    renderPage()

    expect(await screen.findByText('你还没有电脑')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '去添加电脑' })).toBeInTheDocument()
    expect(summary).not.toHaveBeenCalled()
  })

  it('surfaces a Computer list load failure instead of pretending it is empty', () => {
    useComputerStore.setState({ computers: [], loaded: true, loading: false, error: '不可达' })

    renderPage()

    expect(screen.getByText(/加载电脑列表失败/)).toBeInTheDocument()
    expect(screen.queryByText('你还没有电脑')).not.toBeInTheDocument()
  })

  it('does not flash the empty state before the Computer list loads', () => {
    useComputerStore.setState({ computers: [], loaded: false, loading: true, error: null })

    renderPage()

    expect(screen.queryByText('你还没有电脑')).not.toBeInTheDocument()
    expect(screen.queryByText('请选择电脑')).not.toBeInTheDocument()
    expect(screen.getByText('正在加载电脑…')).toBeInTheDocument()
  })

  it('ignores a stale Computer id that is not mine and falls back to my Computer', async () => {
    summary.mockReturnValue(new Promise(() => {}))
    list.mockResolvedValue({ items: [], total: 0 })
    useComputerStore.setState({
      computers: [mineOld, teammate],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => useModelPerformanceStore.getState().selectComputer(99))

    renderPage()

    await waitFor(() => expect(useModelPerformanceStore.getState().computerId).toBe(1))
    await openSpeedTab()
    await waitFor(() =>
      expect(summary).toHaveBeenCalledWith(expect.objectContaining({ computerId: 1 })),
    )
    expect(summary).not.toHaveBeenCalledWith(expect.objectContaining({ computerId: 99 }))
  })

  it('clears a stale Computer id that is not mine when I have multiple Computers', async () => {
    useComputerStore.setState({
      computers: [mineOld, mineNew, teammate],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => useModelPerformanceStore.getState().selectComputer(99))

    await act(async () => {
      renderPage()
    })

    expect(useModelPerformanceStore.getState().computerId).toBe(0)
    expect(screen.getByText('请选择电脑')).toBeInTheDocument()
    expect(summary).not.toHaveBeenCalled()
  })

  it('does not auto-retry forever when the summary request fails', async () => {
    summary.mockRejectedValue(new Error('boom'))
    list.mockResolvedValue({ items: [], total: 0 })
    useComputerStore.setState({
      computers: [mineOld],
      loaded: true,
      loading: false,
      error: null,
    })

    renderPage()
    await waitFor(() => expect(useModelPerformanceStore.getState().computerId).toBe(1))
    await openSpeedTab()

    await waitFor(() => expect(summary).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(summary).toHaveBeenCalledTimes(1)
  })
})
