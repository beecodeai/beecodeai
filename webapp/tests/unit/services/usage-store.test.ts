import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UsageReport } from '@/lib/sdk/modules/usage'

const generate = vi.fn()
const ccusageStatus = vi.fn()

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ usage: { generate, ccusageStatus } }),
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
  ccusageStatus.mockReset()
  useUsageStore.getState().reset()
})

describe('usage store', () => {
  it('keeps the previous report visible while a manual refresh is running', async () => {
    generate.mockResolvedValueOnce(report('first'))
    await useUsageStore.getState().refresh(1, 7)
    const previous = useUsageStore.getState().report

    let resolve!: (value: UsageReport) => void
    generate.mockReturnValueOnce(
      new Promise<UsageReport>((done) => {
        resolve = done
      }),
    )

    const refresh = useUsageStore.getState().refresh(1, 14)
    expect(useUsageStore.getState()).toMatchObject({
      report: previous,
      loading: true,
      error: null,
    })

    const next = report('next')
    resolve(next)
    await refresh
    expect(generate).toHaveBeenLastCalledWith({ computerId: 1, days: 14 })
    expect(useUsageStore.getState()).toMatchObject({ report: next, loading: false, days: 14 })
  })

  it('keeps the previous report and exposes the error when refresh fails', async () => {
    generate.mockResolvedValueOnce(report('first'))
    await useUsageStore.getState().refresh(1, 7)

    generate.mockRejectedValueOnce(new Error('统计超时'))
    await useUsageStore.getState().refresh(1, 7)

    expect(useUsageStore.getState()).toMatchObject({
      loading: false,
      error: '统计超时',
    })
    expect(useUsageStore.getState().report?.since).toBe('first')
  })
})

it('does not request usage without an explicit Computer', async () => {
  useUsageStore.setState({ report: initialReport })
  await useUsageStore.getState().refresh(0)
  expect(generate).not.toHaveBeenCalled()
  expect(useUsageStore.getState().error).toBe('请选择电脑')
})

it('clears the cached report when the Computer changes', async () => {
  generate.mockResolvedValueOnce(report('c1'))
  await useUsageStore.getState().refresh(1, 7)
  expect(useUsageStore.getState().report?.since).toBe('c1')

  generate.mockReturnValueOnce(new Promise(() => {}))
  void useUsageStore.getState().refresh(2, 7)
  expect(useUsageStore.getState()).toMatchObject({
    report: null,
    error: null,
  })
})

describe('useUsageStore request ordering', () => {
  function setupRace() {
    const oldReport = deferred<UsageReport>()
    const currentReport = deferred<UsageReport>()
    generate.mockImplementation(({ computerId, days }: { computerId: number; days: number }) => {
      if (computerId === 1 && days === 30) return oldReport.promise
      return currentReport.promise
    })
    return { oldReport, currentReport }
  }

  async function startSwitchBack() {
    void useUsageStore.getState().refresh(1, 30)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 1, days: 30 }))

    void useUsageStore.getState().refresh(2, 7)
    await vi.waitFor(() => expect(generate).toHaveBeenCalledWith({ computerId: 2, days: 7 }))

    void useUsageStore.getState().refresh(1, 7)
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

describe('useUsageStore concurrent first load', () => {
  it('lands both the report and the ccusage status when a computer is selected', async () => {
    // 选电脑会同时触发 report 与 ccusageStatus：两条响应都必须落地，报告刷新不能取消状态请求。
    const pendingReport = deferred<UsageReport>()
    const pendingStatus = deferred<{
      installable: boolean
      available: boolean
      installing: boolean
    }>()
    generate.mockReturnValue(pendingReport.promise)
    ccusageStatus.mockReturnValue(pendingStatus.promise)

    const reportPromise = useUsageStore.getState().refresh(1, 7)
    const statusPromise = useUsageStore.getState().refreshCcusage(1)

    pendingReport.resolve(report('fresh'))
    pendingStatus.resolve({ installable: true, available: false, installing: false })
    await Promise.all([reportPromise, statusPromise])

    expect(useUsageStore.getState().report?.since).toBe('fresh')
    expect(useUsageStore.getState().ccusageStatus).toEqual({
      installable: true,
      available: false,
      installing: false,
    })
    expect(useUsageStore.getState().error).toBeNull()
  })

  it('still lands the report when the ccusage status resolves first', async () => {
    const pendingReport = deferred<UsageReport>()
    const pendingStatus = deferred<{
      installable: boolean
      available: boolean
      installing: boolean
    }>()
    generate.mockReturnValue(pendingReport.promise)
    ccusageStatus.mockReturnValue(pendingStatus.promise)

    const statusPromise = useUsageStore.getState().refreshCcusage(1)
    const reportPromise = useUsageStore.getState().refresh(1, 7)

    pendingStatus.resolve({ installable: true, available: true, installing: false })
    pendingReport.resolve(report('later'))
    await Promise.all([reportPromise, statusPromise])

    expect(useUsageStore.getState().report?.since).toBe('later')
    expect(useUsageStore.getState().ccusageStatus?.available).toBe(true)
  })
})
