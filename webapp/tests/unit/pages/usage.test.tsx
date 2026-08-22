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
    let resolveGenerate: (value: any) => void
    generate.mockReturnValue(
      new Promise((resolve) => {
        resolveGenerate = resolve
      }),
    )

    await act(async () => {
      render(
        <MemoryRouter>
          <UsagePage />
        </MemoryRouter>,
      )
    })

    await waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))

    // Directly test store's setDays action
    act(() => {
      useUsageStore.getState().setDays(14)
    })
    expect(useUsageStore.getState().pendingDays).toBe(14)

    // Now trigger refresh via the component
    await act(async () => {
      const button14 = screen.getByText('14 天')
      button14.click()
    })

    // Wait for pending state to appear in UI
    await waitFor(
      () => {
        expect(screen.getByText('正在生成 14 天报告…')).toBeInTheDocument()
      },
      { timeout: 3000 },
    )

    // Resolve the pending request
    act(() => {
      resolveGenerate!({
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
  })
})
