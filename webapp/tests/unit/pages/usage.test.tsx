import { act, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const generate = vi.fn()
const listComputers = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ usage: { generate }, computer: { list: listComputers } }),
}))

import { UsagePage } from '@/pages/usage'
import { useComputerStore } from '@/services/computer-store'
import { useUsageStore } from '@/services/usage-store'

afterEach(() => {
  generate.mockReset()
  listComputers.mockReset().mockResolvedValue([])
  useUsageStore.getState().reset()
  useComputerStore.getState().reset()
})

describe('UsagePage', () => {
  it('starts the first report automatically and shows a loading state', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Workstation',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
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

  it('requires the user to choose a Computer before generating a report', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Workstation',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })
    // Header button shows "选择电脑" when no computer selected
    expect(screen.getByRole('button', { name: /选择电脑/i })).toBeInTheDocument()
    expect(screen.getByText('先选择一台电脑')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '生成' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '7 天' })).not.toBeInTheDocument()
    expect(screen.queryByText('北京时间 · 读取所选电脑的 Runtime 用量日志')).not.toBeInTheDocument()
    expect(screen.queryByText('0')).not.toBeInTheDocument()
    expect(generate).not.toHaveBeenCalled()
  })

  it('collapses an unavailable ccusage report into one page-level action', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 4,
          name: 'backup-host',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    act(() => useUsageStore.getState().selectComputer(4))
    generate.mockResolvedValue({
      generatedAt: Date.now(),
      durationMs: 2,
      since: '2026-08-24',
      until: '2026-08-30',
      timezone: 'Asia/Shanghai',
      ccusageVersion: 'external',
      sources: ['claude', 'codex', 'opencode', 'goose', 'pi', 'qwen', 'kimi'].map((source) => ({
        source,
        status: 'unavailable',
      })),
      taskUsage: [],
      attribution: {
        matchedSessions: 0,
        totalSessions: 0,
        matchedTokens: 0,
        totalSessionTokens: 0,
        sessionTokenCoverage: null,
      },
    })

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    expect(await screen.findByText('ccusage 当前不可用')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '前往电脑管理' })).toBeInTheDocument()
    expect(screen.queryByText('各 Runtime 用量')).not.toBeInTheDocument()
    expect(screen.queryAllByText('该 Runtime 的用量来源不可用')).toHaveLength(0)
  })

  it('shows pending state when switching day range', async () => {
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          name: 'Workstation',
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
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
