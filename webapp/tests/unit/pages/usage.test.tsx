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
    expect(generate).not.toHaveBeenCalled()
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
