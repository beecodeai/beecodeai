import { describe, expect, it, vi } from 'vitest'
import { createUsageGenerateHandler } from '../../src/handlers/usage'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx: HandlerCtx = {
  registry: {} as SessionRegistry,
  requestId: 'request-1',
}

const emptyReport = {
  generatedAt: 123,
  durationMs: 10,
  since: '2026-07-20',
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

describe('usage/generate handler', () => {
  it('uses only local Session attribution and does not read center Task or Agent tables', async () => {
    const generateReport = vi.fn(async () => emptyReport)
    const handler = createUsageGenerateHandler({
      getDatabase: () => ({}) as never,
      listSessions: () => [{ id: 191146 }] as never,
      generateReport: generateReport as never,
      runCommand: vi.fn() as never,
    })

    await expect(handler(ctx, { days: 14 })).resolves.toEqual(emptyReport)
    expect(generateReport).toHaveBeenCalledWith(
      { days: 14, timezone: 'Asia/Shanghai' },
      expect.objectContaining({
        sessions: [{ id: 191146 }],
        sources: [
          'claude',
          'codex',
          'opencode',
          'goose',
          'pi',
          'qwencode',
          'kimicode',
          'deepseekharness',
          'codebuddy',
          'mimocode',
        ],
        tasks: [],
        agents: [],
      }),
    )
  })

  it('rejects unsupported date ranges before running ccusage', async () => {
    const generateReport = vi.fn()
    const handler = createUsageGenerateHandler({
      getDatabase: () => ({}) as never,
      listSessions: vi.fn() as never,
      generateReport: generateReport as never,
      runCommand: vi.fn() as never,
    })

    await expect(handler(ctx, { days: 15 })).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(generateReport).not.toHaveBeenCalled()
  })

  it('shares an in-flight generation for duplicate refresh requests', async () => {
    let resolveReport!: (value: typeof emptyReport) => void
    const pending = new Promise<typeof emptyReport>((resolve) => {
      resolveReport = resolve
    })
    const generateReport = vi.fn(() => pending)
    const handler = createUsageGenerateHandler({
      getDatabase: () => ({}) as never,
      listSessions: () => [] as never,
      generateReport: generateReport as never,
      runCommand: vi.fn() as never,
    })

    const first = handler(ctx, { days: 7 })
    const second = handler(ctx, { days: 7 })
    resolveReport({ ...emptyReport, generatedAt: 456 })

    await expect(Promise.all([first, second])).resolves.toEqual([
      { ...emptyReport, generatedAt: 456 },
      { ...emptyReport, generatedAt: 456 },
    ])
    expect(generateReport).toHaveBeenCalledTimes(1)
  })

  it('rejects a different date range while generation is in progress', async () => {
    let resolveReport!: (value: typeof emptyReport) => void
    const pending = new Promise<typeof emptyReport>((resolve) => {
      resolveReport = resolve
    })
    const generateReport = vi.fn(() => pending)
    const handler = createUsageGenerateHandler({
      getDatabase: () => ({}) as never,
      listSessions: () => [] as never,
      generateReport: generateReport as never,
      runCommand: vi.fn() as never,
    })

    const first = handler(ctx, { days: 7 })
    await expect(handler(ctx, { days: 14 })).rejects.toMatchObject({
      code: 'UsageGenerationInProgress',
    })
    resolveReport(emptyReport)
    await expect(first).resolves.toEqual(emptyReport)
    expect(generateReport).toHaveBeenCalledTimes(1)
  })
})
