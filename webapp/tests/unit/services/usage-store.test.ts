import { afterEach, describe, expect, it, vi } from 'vitest'

const generate = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ usage: { generate } }),
}))

import type { UsageReport } from '@/lib/sdk/modules/usage'
import { useUsageStore } from '@/services/usage-store'

const report: UsageReport = {
  generatedAt: 1,
  durationMs: 20,
  since: '2026-07-27',
  until: '2026-08-02',
  timezone: 'Asia/Shanghai',
  ccusageVersion: '20.0.19',
  sources: [],
  taskUsage: [],
  attribution: {
    matchedSessions: 0,
    totalSessions: 0,
    matchedTokens: 0,
    totalSessionTokens: 0,
    sessionTokenCoverage: null,
  },
}

afterEach(() => {
  generate.mockReset()
  useUsageStore.getState().reset()
})

describe('usage store', () => {
  it('keeps the previous report visible while a manual refresh is running', async () => {
    useUsageStore.getState().selectComputer('computer-1')
    useUsageStore.setState({ report })
    let resolve!: (value: UsageReport) => void
    generate.mockReturnValue(
      new Promise<UsageReport>((done) => {
        resolve = done
      }),
    )

    const refresh = useUsageStore.getState().refresh(14)
    expect(useUsageStore.getState()).toMatchObject({ report, loading: true, error: null })

    const next = { ...report, generatedAt: 2 }
    resolve(next)
    await refresh
    expect(generate).toHaveBeenCalledWith({ computerId: 'computer-1', days: 14 })
    expect(useUsageStore.getState()).toMatchObject({ report: next, loading: false, days: 14 })
  })

  it('keeps the previous report and exposes the error when refresh fails', async () => {
    useUsageStore.getState().selectComputer('computer-1')
    useUsageStore.setState({ report })
    generate.mockRejectedValue(new Error('统计超时'))

    await useUsageStore.getState().refresh(7)

    expect(useUsageStore.getState()).toMatchObject({ report, loading: false, error: '统计超时' })
  })
})

it('does not request usage without an explicit Computer and isolates reports when selection changes', async () => {
  useUsageStore.setState({ report })
  await useUsageStore.getState().refresh(7)
  expect(generate).not.toHaveBeenCalled()
  expect(useUsageStore.getState().error).toBe('请选择电脑')

  useUsageStore.getState().selectComputer('computer-2')
  expect(useUsageStore.getState()).toMatchObject({
    computerId: 'computer-2',
    report: null,
    error: null,
  })
})
