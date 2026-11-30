import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const generate = vi.fn()
const ccusageStatus = vi.fn()
const ccusageInstall = vi.fn()
const listComputers = vi.fn()
const listProviders = vi.fn()
const summary = vi.fn()
const list = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    usage: { generate, ccusageStatus, ccusageInstall },
    computer: { list: listComputers },
    modelProvider: { list: listProviders },
    modelPerformance: { summary, list },
  }),
}))

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 7 } }),
}))

import { PerformancePage } from '@/pages/performance'
import { useComputerStore } from '@/services/computer-store'
import { useModelPerformanceStore } from '@/services/model-performance-store'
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

function usageReport(overrides: Record<string, unknown> = {}) {
  return {
    generatedAt: Date.now(),
    durationMs: 100,
    since: '2026-09-10',
    until: '2026-09-16',
    timezone: 'Asia/Shanghai',
    ccusageVersion: '1.0.0',
    sources: [],
    taskUsage: [],
    attribution: {
      matchedSessions: 0,
      totalSessions: 0,
      matchedTokens: 0,
      totalSessionTokens: 0,
      sessionTokenCoverage: null,
    },
    ...overrides,
  }
}

beforeEach(() => {
  listComputers.mockReset().mockResolvedValue([])
  listProviders.mockReset().mockResolvedValue([])
  summary.mockReset()
  list.mockReset()
  ccusageStatus.mockReset().mockResolvedValue({
    installable: true,
    available: true,
    version: '20.0.20',
    installing: false,
  })
  ccusageInstall.mockReset().mockResolvedValue({ installing: true })
  useUsageStore.getState().reset()
  useComputerStore.getState().reset()
  useModelPerformanceStore.getState().reset()
})

afterEach(() => {
  generate.mockReset()
  listComputers.mockReset().mockResolvedValue([])
  useUsageStore.getState().reset()
  useComputerStore.getState().reset()
  useModelPerformanceStore.getState().reset()
})

function renderPage() {
  return render(
    <MemoryRouter>
      <PerformancePage />
    </MemoryRouter>,
  )
}

describe('用量统计 · Token 用量 Tab', () => {
  it('keeps the ccusage install card visible without blocking the DSH report', async () => {
    ccusageStatus.mockResolvedValue({ installable: true, available: false, installing: false })
    useComputerStore.setState({
      computers: [computer(1, 'Workstation', 7, 1)],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockResolvedValue(
      usageReport({
        sources: [
          {
            source: 'deepseekharness',
            status: 'ok',
            totals: {
              inputTokens: 10,
              outputTokens: 5,
              cacheReadTokens: 90,
              cacheCreationTokens: 0,
              totalTokens: 105,
              cacheHitRate: 0.9,
              reasoningTokens: 2,
            },
            daily: [],
            models: [],
            callCount: 3,
          },
        ],
        warnings: ['deepseekharness: 跳过 1 个无法解析的会话日志'],
      }),
    )

    renderPage()

    const install = await screen.findByRole('button', { name: '安装统计工具' })
    expect(screen.getByText('统计工具未安装')).toBeInTheDocument()
    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(await screen.findByText('DeepSeek Harness')).toBeInTheDocument()
    expect(screen.getByText('用量统计有 1 条告警')).toBeInTheDocument()
    expect(screen.getByText('调用 3 次 · 思考 2')).toBeInTheDocument()
    await act(async () => install.click())
    expect(ccusageInstall).toHaveBeenCalledWith({ computerId: 1 })
    expect(screen.getByText('正在安装统计工具…')).toBeInTheDocument()
  })

  it('hides the upgrade button when the Computer cannot install ccusage', async () => {
    ccusageStatus.mockResolvedValue({
      installable: false,
      available: true,
      version: 'ccusage 20.1.2',
      installing: false,
    })
    useComputerStore.setState({
      computers: [computer(1, 'Phone', 7, 1)],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      renderPage()
    })

    expect(await screen.findByText('ccusage v20.1.2')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '升级' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '安装统计工具' })).not.toBeInTheDocument()
  })

  it('shows only the unavailable title when ccusage is missing and cannot be installed', async () => {
    ccusageStatus.mockResolvedValue({ installable: false, available: false, installing: false })
    useComputerStore.setState({
      computers: [computer(1, 'Phone', 7, 1)],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      renderPage()
    })

    expect(await screen.findByText('统计工具不可用')).toBeInTheDocument()
    expect(
      screen.queryByText('统计工具随 App 更新。请升级或重新安装 App 后再试。'),
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '安装统计工具' })).not.toBeInTheDocument()
  })

  it('starts the first report automatically and shows a loading state', async () => {
    useComputerStore.setState({
      computers: [computer(1, 'Workstation', 7, 1)],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      renderPage()
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(screen.getByRole('button', { name: '刷新' })).toBeDisabled()
  })

  it('shows a clear empty state with an entry when I have no Computer of my own', async () => {
    useComputerStore.setState({
      computers: [computer(2, 'Teammate', 8, 999)],
      loaded: true,
      loading: false,
      error: null,
    })
    await act(async () => {
      renderPage()
    })

    expect(screen.getByText('你还没有电脑')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '去添加电脑' })).toBeInTheDocument()
    expect(screen.queryByText('Teammate')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '7 天' })).not.toBeInTheDocument()
    expect(generate).not.toHaveBeenCalled()
  })

  it('surfaces a Computer list load failure instead of pretending it is empty', async () => {
    useComputerStore.setState({ computers: [], loaded: true, loading: false, error: '不可达' })
    await act(async () => {
      renderPage()
    })

    expect(screen.getByText(/加载电脑列表失败/)).toBeInTheDocument()
    expect(screen.queryByText('你还没有电脑')).not.toBeInTheDocument()
  })

  it('does not auto-select when I have multiple Computers and only lists my Computers', async () => {
    useComputerStore.setState({
      computers: [
        computer(1, 'Mine-old', 7, 10),
        computer(2, 'Mine-new', 7, 20),
        computer(3, 'Teammate', 8, 999),
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      renderPage()
    })

    expect(screen.getByText('请选择电脑')).toBeInTheDocument()
    expect(useModelPerformanceStore.getState().computerId).toBe(0)
    expect(generate).not.toHaveBeenCalled()
    // 选择器关闭即卸载（共享 Drawer 外壳）：打开后断言候选只含我的电脑。
    fireEvent.click(screen.getAllByRole('button', { name: '选择电脑' })[0]!)
    expect(await screen.findByText('Mine-new')).toBeInTheDocument()
    expect(screen.queryByText('Teammate')).not.toBeInTheDocument()
  })

  it('auto-selects when I have exactly one Computer', async () => {
    useComputerStore.setState({
      computers: [computer(1, 'Mine', 7, 10)],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      renderPage()
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(useModelPerformanceStore.getState().computerId).toBe(1)
  })

  it('ignores a stale Computer id that is not mine and falls back to my Computer', async () => {
    useComputerStore.setState({
      computers: [computer(1, 'Mine', 7, 10), computer(3, 'Teammate', 8, 999)],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => useModelPerformanceStore.getState().selectComputer(99))
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      renderPage()
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(generate).not.toHaveBeenCalledWith(expect.objectContaining({ computerId: 99 }))
    expect(useModelPerformanceStore.getState().computerId).toBe(1)
  })

  it('clears a stale Computer id that is not mine when I have multiple Computers', async () => {
    useComputerStore.setState({
      computers: [
        computer(1, 'Mine-old', 7, 10),
        computer(2, 'Mine-new', 7, 20),
        computer(3, 'Teammate', 8, 999),
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => useModelPerformanceStore.getState().selectComputer(99))
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      renderPage()
    })

    expect(useModelPerformanceStore.getState().computerId).toBe(0)
    expect(screen.getByText('请选择电脑')).toBeInTheDocument()
    expect(generate).not.toHaveBeenCalled()
  })

  it('does not auto-retry forever when the report request fails', async () => {
    useComputerStore.setState({
      computers: [computer(1, 'Mine', 7, 10)],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockRejectedValue(new Error('boom'))

    await act(async () => {
      renderPage()
    })

    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('shows pending state when switching day range', async () => {
    useComputerStore.setState({
      computers: [computer(1, 'Workstation', 7, 1)],
      loaded: true,
      loading: false,
      error: null,
    })
    let resolveInitial: (value: unknown) => void = () => {}
    let resolveSwitched: (value: unknown) => void = () => {}
    generate.mockImplementation(({ days }: { days: number }) => {
      return new Promise((resolve) => {
        if (days === 7) resolveInitial = resolve
        else resolveSwitched = resolve
      })
    })

    await act(async () => {
      renderPage()
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))

    act(() => {
      resolveInitial(
        usageReport({
          since: '2026-08-01',
          until: '2026-08-07',
        }),
      )
    })
    await waitFor(() => expect(screen.getByText(/2026-08-01 至 2026-08-07/)).toBeInTheDocument())

    await act(async () => {
      screen.getByRole('button', { name: '14 天' }).click()
    })

    await waitFor(
      () => {
        expect(screen.getByText('正在生成 14 天报告…')).toBeInTheDocument()
        expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 14 })
      },
      { timeout: 3000 },
    )

    act(() => {
      resolveSwitched(usageReport({ since: '2026-08-01', until: '2026-08-14' }))
    })

    await waitFor(() => expect(screen.queryByText('正在生成 14 天报告…')).not.toBeInTheDocument(), {
      timeout: 2000,
    })
    expect(useUsageStore.getState().days).toBe(14)
    expect(useUsageStore.getState().report?.until).toBe('2026-08-14')
  })
})
