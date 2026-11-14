import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createPerformanceListHandler,
  createPerformanceSummaryHandler,
} from '../../../src/handlers/performance'
import { PerformanceStore } from '../../../src/model-performance/store'
import type { PerformanceRecord } from '../../../src/model-performance/types'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'performance-handler-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

const record = (overrides: Partial<PerformanceRecord> = {}): PerformanceRecord => ({
  startedAt: 1_000,
  sessionId: 1,
  taskId: 2,
  agentId: 3,
  runtimeType: 'claude',
  providerId: 4,
  modelApi: 'anthropic.messages',
  requestedModel: 'deepseek-v4-flash',
  responseModel: 'deepseek-v4-flash',
  endpointClass: 'anthropic.messages',
  isStream: true,
  upstreamHeadersMs: 10,
  firstBodyByteMs: 20,
  firstModelEventMs: 30,
  firstOutputEventMs: 35,
  generationMs: 70,
  totalMs: 100,
  streamGapMaxMs: 5,
  outcome: 'completed',
  httpStatus: 200,
  errorClass: null,
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 20,
  cacheWriteTokens: null,
  reasoningTokens: null,
  visibleOutputBytes: 100,
  requestBodySentMs: 25,
  requestBytes: 1000,
  responseBytes: 500,
  requestHeaderBytes: 100,
  responseHeaderBytes: 50,
  responseCompression: 'none',
  proxyMode: 'direct',
  proxySource: 'none',
  requestPath: '/v1/messages',
  upstreamRequestId: null,
  timezone: 'Asia/Shanghai',
  ...overrides,
})

describe('performance handlers read the store through a getter', () => {
  it('returns records that arrive after the handler was created (lazy start)', async () => {
    let store: PerformanceStore | null = null
    const dependencies = {
      store: () => store,
      droppedCount: () => 0,
      observeFailuresCount: () => 0,
    }
    const summary = createPerformanceSummaryHandler(dependencies)
    const list = createPerformanceListHandler(dependencies)

    const before = (await summary(undefined as never, { since: 0, until: 10_000 })) as {
      totals: { requests: number }
    }
    expect(before.totals.requests).toBe(0)

    const created = new PerformanceStore({ dbPath: join(dir, 'p.db'), now: () => 2_000 })
    created.enqueue(record())
    store = created

    const after = (await summary(undefined as never, { since: 0, until: 10_000 })) as {
      totals: { requests: number }
    }
    expect(after.totals.requests).toBe(1)
    const listed = (await list(undefined as never, { since: 0, until: 10_000 })) as {
      total: number
    }
    expect(listed.total).toBe(1)
    created.close()
  })

  it('forwards modelOnly/problemOnly to the store and rejects non-boolean values', async () => {
    const store = new PerformanceStore({ dbPath: join(dir, 'filter.db'), now: () => 2_000 })
    store.enqueue(record())
    store.enqueue(record({ outcome: 'cancelled', errorClass: null }))
    store.enqueue(record({ endpointClass: 'other', requestPath: '/v1/files' }))
    const list = createPerformanceListHandler({
      store: () => store,
      droppedCount: () => 0,
      observeFailuresCount: () => 0,
    })

    const filtered = (await list(undefined as never, {
      since: 0,
      until: 10_000,
      modelOnly: true,
      problemOnly: true,
    })) as { total: number; items: Array<{ outcome: string }> }
    expect(filtered.total).toBe(1)
    expect(filtered.items[0].outcome).toBe('cancelled')

    await expect(
      list(undefined as never, { since: 0, until: 10_000, modelOnly: 'yes' }),
    ).rejects.toThrow()
    await expect(
      list(undefined as never, { since: 0, until: 10_000, problemOnly: 1 }),
    ).rejects.toThrow()
    store.close()
  })
})
