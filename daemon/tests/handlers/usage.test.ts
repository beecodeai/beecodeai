import { describe, expect, it, vi } from 'vitest'
import { createUsageGenerateHandler } from '../../src/handlers/usage'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx: HandlerCtx = {
  registry: {} as SessionRegistry,
  requestId: 'request-1',
}

const emptyReport = {
  generated_at: 123,
  duration_ms: 10,
  since: '2026-07-20',
  until: '2026-08-02',
  timezone: 'Asia/Shanghai',
  ccusage_version: '20.0.19',
  sources: [],
  task_usage: [],
  attribution: {
    matched_sessions: 0,
    total_sessions: 0,
    matched_tokens: 0,
    total_session_tokens: 0,
    session_token_coverage: null,
  },
}

describe('usage/generate handler', () => {
  it('loads attribution metadata and generates the requested report', async () => {
    const generateReport = vi.fn(async () => emptyReport)
    const handler = createUsageGenerateHandler({
      getDatabase: () => ({}) as never,
      listSessions: () => [{ id: 'session-1' }] as never,
      listTasks: () => [{ id: 'task-1' }] as never,
      listAgents: () => [{ id: 'agent-1' }] as never,
      generateReport: generateReport as never,
      runCommand: vi.fn() as never,
    })

    await expect(handler(ctx, { days: 14 })).resolves.toEqual(emptyReport)
    expect(generateReport).toHaveBeenCalledWith(
      { days: 14, timezone: 'Asia/Shanghai' },
      expect.objectContaining({
        sessions: [{ id: 'session-1' }],
        tasks: [{ id: 'task-1' }],
        agents: [{ id: 'agent-1' }],
      }),
    )
  })

  it('rejects unsupported date ranges before running ccusage', async () => {
    const generateReport = vi.fn()
    const handler = createUsageGenerateHandler({
      getDatabase: () => ({}) as never,
      listSessions: vi.fn() as never,
      listTasks: vi.fn() as never,
      listAgents: vi.fn() as never,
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
      listTasks: () => [] as never,
      listAgents: () => [] as never,
      generateReport: generateReport as never,
      runCommand: vi.fn() as never,
    })

    const first = handler(ctx, { days: 7 })
    const second = handler(ctx, { days: 7 })
    resolveReport({ ...emptyReport, generated_at: 456 })

    await expect(Promise.all([first, second])).resolves.toEqual([
      { ...emptyReport, generated_at: 456 },
      { ...emptyReport, generated_at: 456 },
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
      listTasks: () => [] as never,
      listAgents: () => [] as never,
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
