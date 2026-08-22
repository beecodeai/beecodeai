import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UsageReport } from '@/lib/sdk/modules/usage'

const generate = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ usage: { generate } }),
}))

import { useUsageStore } from '@/services/usage-store'

const initialReport: UsageReport = {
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

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function report(since: string): UsageReport {
  return { ...initialReport, since, until: since, generatedAt: Date.now() }
}

afterEach(() => {
  generate.mockReset()
  useUsageStore.getState().reset()
})

describe('usage store', () => {
  it('keeps the previous report visible while a manual refresh is running', async () => {
    useUsageStore.getState().selectComputer(1)
    useUsageStore.setState({ report: initialReport })
    let resolve!: (value: UsageReport) => void
    generate.mockReturnValue(
      new Promise<UsageReport>((done) => {
        resolve = done
      }),
    )

    const refresh = useUsageStore.getState().refresh(14)
    expect(useUsageStore.getState()).toMatchObject({
      report: initialReport,
      loading: true,
      error: null,
    })

    const next = { ...initialReport, generatedAt: 2 }
    resolve(next)
    await refresh
    expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 14 })
    expect(useUsageStore.getState()).toMatchObject({ report: next, loading: false, days: 14 })
  })

  it('keeps the previous report and exposes the error when refresh fails', async () => {
    useUsageStore.getState().selectComputer(1)
    useUsageStore.setState({ report: initialReport })
    generate.mockRejectedValue(new Error('统计超时'))

    await useUsageStore.getState().refresh(7)

    expect(useUsageStore.getState()).toMatchObject({
      report: initialReport,
      loading: false,
      error: '统计超时',
    })
  })
})

it('does not request usage without an explicit Computer and isolates reports when selection changes', async () => {
  useUsageStore.setState({ report: initialReport })
  await useUsageStore.getState().refresh(7)
  expect(generate).not.toHaveBeenCalled()
  expect(useUsageStore.getState().error).toBe('请选择电脑')

  useUsageStore.getState().selectComputer(2)
  expect(useUsageStore.getState()).toMatchObject({
    computerId: 2,
    report: null,
    error: null,
  })
})

describe('useUsageStore request ordering', () => {
  function setupRace() {
    const oldReport = deferred<UsageReport>()
    const computerBReport = deferred<UsageReport>()
    const currentReport = deferred<UsageReport>()
    generate.mockImplementation(({ computerId, days }: { computerId: number; days: number }) => {
      if (computerId === 1 && days === 30) return oldReport.promise
      if (computerId === 2) return computerBReport.promise
      return currentReport.promise
    })
    return { oldReport, currentReport }
  }

  async function startSwitchBack() {
    useUsageStore.getState().selectComputer(1)
    void useUsageStore.getState().refresh(30)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 30 }))

    useUsageStore.getState().selectComputer(2)
    void useUsageStore.getState().refresh(7)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 2, days: 7 }))

    useUsageStore.getState().selectComputer(1)
    void useUsageStore.getState().refresh(7)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 7 }))
  }

  it('ignores an old request that returns after switching away and back', async () => {
    const { oldReport, currentReport } = setupRace()
    await startSwitchBack()

    currentReport.resolve(report('current'))
    await vi.waitFor(() => expect(useUsageStore.getState().report?.since).toBe('current'))

    oldReport.resolve(report('old'))
    await Promise.resolve()
    expect(useUsageStore.getState().report?.since).toBe('current')
    expect(useUsageStore.getState().days).toBe(7)
  })

  it('does not publish an old result before the current request resolves', async () => {
    const { oldReport, currentReport } = setupRace()
    await startSwitchBack()

    oldReport.resolve(report('old'))
    await Promise.resolve()
    expect(useUsageStore.getState().report).toBeNull()

    currentReport.resolve(report('current'))
    await vi.waitFor(() => expect(useUsageStore.getState().report?.since).toBe('current'))
  })
})
