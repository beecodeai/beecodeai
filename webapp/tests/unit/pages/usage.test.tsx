import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const generate = vi.fn()
const ccusageStatus = vi.fn()
const ccusageInstall = vi.fn()
const listComputers = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({
    usage: { generate, ccusageStatus, ccusageInstall },
    computer: { list: listComputers },
  }),
}))

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 7 } }),
}))

import { UsagePage } from '@/pages/usage'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'

beforeEach(() => {
  listComputers.mockReset().mockResolvedValue([])
  ccusageStatus.mockReset().mockResolvedValue({
    installable: true,
    available: true,
    version: '20.0.20',
    installing: false,
  })
  ccusageInstall.mockReset().mockResolvedValue({ installing: true })
})

afterEach(() => {
  generate.mockReset()
  listComputers.mockReset().mockResolvedValue([])
  useUsageStore.getState().reset()
  useComputerStore.getState().reset()
})

describe('UsagePage', () => {
  it('keeps the ccusage install card visible without blocking the DSH report', async () => {
    ccusageStatus.mockResolvedValue({
      installable: true,
      available: false,
      installing: false,
    })
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Workstation',
          ownerUserId: 7,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => useUsageStore.getState().selectComputer(1))
    generate.mockResolvedValue({
      generatedAt: Date.now(),
      durationMs: 100,
      since: '2026-09-10',
      until: '2026-09-16',
      timezone: 'Asia/Shanghai',
      ccusageVersion: '1.0.0',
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
      taskUsage: [],
      attribution: {
        matchedSessions: 0,
        totalSessions: 0,
        matchedTokens: 0,
        totalSessionTokens: 0,
        sessionTokenCoverage: null,
      },
      warnings: ['deepseekharness: 跳过 1 个无法解析的会话日志'],
    })

    render(
      <MemoryRouter>
        <UsagePage />
      </MemoryRouter>,
    )

    const install = await screen.findByRole('button', { name: '安装 ccusage' })
    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(await screen.findByText('DeepSeek Harness')).toBeInTheDocument()
    expect(screen.getByText('用量统计有 1 条告警')).toBeInTheDocument()
    expect(screen.getByText('调用 3 次 · 思考 2')).toBeInTheDocument()
    await act(async () => install.click())
    expect(ccusageInstall).toHaveBeenCalledWith({ computerId: 1 })
    expect(screen.getByText('正在安装 ccusage…')).toBeInTheDocument()
  })

  it('starts the first report automatically and shows a loading state', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Workstation',
          ownerUserId: 7,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => {
      useUsageStore.getState().selectComputer(1)
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(screen.getByRole('button', { name: '生成中' })).toBeDisabled()
  })

  it('shows a clear empty state with an entry when I have no Computer of my own', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 2,
          name: 'Teammate',
          ownerUserId: 8,
          lastSeenAt: 999,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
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
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    expect(screen.getByText(/加载电脑列表失败/)).toBeInTheDocument()
    expect(screen.queryByText('你还没有电脑')).not.toBeInTheDocument()
  })

  it('does not auto-select when I have multiple Computers and only lists my Computers', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Mine-old',
          ownerUserId: 7,
          lastSeenAt: 10,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 2,
          name: 'Mine-new',
          ownerUserId: 7,
          lastSeenAt: 20,
          deletedAt: null,
          createdAt: 2,
          updatedAt: 2,
        },
        {
          id: 3,
          name: 'Teammate',
          ownerUserId: 8,
          lastSeenAt: 999,
          deletedAt: null,
          createdAt: 3,
          updatedAt: 3,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    expect(screen.getByText('请选择电脑')).toBeInTheDocument()
    expect(useUsageStore.getState().computerId).toBe(0)
    expect(generate).not.toHaveBeenCalled()
    // PickerModal 始终渲染候选项，可直接断言同事的电脑不在候选中
    expect(screen.getAllByText('Mine-new').length).toBeGreaterThan(0)
    expect(screen.queryByText('Teammate')).not.toBeInTheDocument()
  })

  it('auto-selects when I have exactly one Computer', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Mine',
          ownerUserId: 7,
          lastSeenAt: 10,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(useUsageStore.getState().computerId).toBe(1)
  })

  it('ignores a stale Computer id that is not mine and falls back to my Computer', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Mine',
          ownerUserId: 7,
          lastSeenAt: 10,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 3,
          name: 'Teammate',
          ownerUserId: 8,
          lastSeenAt: 999,
          deletedAt: null,
          createdAt: 3,
          updatedAt: 3,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => useUsageStore.getState().selectComputer(99))
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
    expect(generate).not.toHaveBeenCalledWith(expect.objectContaining({ computerId: 99 }))
    expect(useUsageStore.getState().computerId).toBe(1)
  })

  it('clears a stale Computer id that is not mine when I have multiple Computers', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Mine-old',
          ownerUserId: 7,
          lastSeenAt: 10,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: 2,
          name: 'Mine-new',
          ownerUserId: 7,
          lastSeenAt: 20,
          deletedAt: null,
          createdAt: 2,
          updatedAt: 2,
        },
        {
          id: 3,
          name: 'Teammate',
          ownerUserId: 8,
          lastSeenAt: 999,
          deletedAt: null,
          createdAt: 3,
          updatedAt: 3,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => useUsageStore.getState().selectComputer(99))
    generate.mockReturnValue(new Promise(() => {}))

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    expect(useUsageStore.getState().computerId).toBe(0)
    expect(screen.getByText('请选择电脑')).toBeInTheDocument()
    expect(generate).not.toHaveBeenCalled()
  })

  it('does not auto-retry forever when the report request fails', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Mine',
          ownerUserId: 7,
          lastSeenAt: 10,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    generate.mockRejectedValue(new Error('boom'))

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    await waitFor(() => expect(generate).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(generate).toHaveBeenCalledTimes(1)
  })

  it('shows pending state when switching day range', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Workstation',
          ownerUserId: 7,
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      loaded: true,
      loading: false,
      error: null,
    })
    act(() => {
      useUsageStore.getState().selectComputer(1)
    })
    let resolveInitial: (value: any) => void
    let resolveSwitched: (value: any) => void
    generate.mockImplementation(({ days }: { days: number }) => {
      if (days === 7) {
        return new Promise((resolve) => {
          resolveInitial = resolve
        })
      }
      return new Promise((resolve) => {
        resolveSwitched = resolve
      })
    })

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))

    act(() => {
      resolveInitial!({
        generatedAt: Date.now(),
        durationMs: 100,
        since: '2026-08-01',
        until: '2026-08-07',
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
      })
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
      resolveSwitched!({
        generatedAt: Date.now(),
        durationMs: 100,
        since: '2026-08-01',
        until: '2026-08-14',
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
      })
    })

    await waitFor(() => expect(screen.queryByText('正在生成 14 天报告…')).not.toBeInTheDocument(), {
      timeout: 2000,
    })
    expect(useUsageStore.getState().days).toBe(14)
    expect(useUsageStore.getState().report?.until).toBe('2026-08-14')
  })
})
