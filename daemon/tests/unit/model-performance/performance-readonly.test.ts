import { Database } from 'bun:sqlite'
import {
  closeSync,
  mkdtempSync,
  openSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  createPerformanceListHandler,
  createPerformanceSummaryHandler,
} from '../../../src/handlers/performance'
import {
  createLocalModelGatewayService,
  getActiveLocalModelGateway,
  setActiveLocalModelGateway,
  setActiveLocalModelGatewayService,
} from '../../../src/local-model-gateway/service'
import {
  isPerformanceDbUnusable,
  openPerformanceStoreReadOnly,
  PerformanceDbCorruptError,
  PerformanceStore,
  quarantinePerformanceDb,
} from '../../../src/model-performance/store'
import type { PerformanceRecord } from '../../../src/model-performance/types'

let dir: string
let previousDir: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'performance-readonly-'))
  previousDir = process.env.BEECODEAI_DIR
  process.env.BEECODEAI_DIR = dir
})

afterEach(() => {
  setActiveLocalModelGateway(null)
  setActiveLocalModelGatewayService(null)
  if (previousDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDir
  rmSync(dir, { recursive: true, force: true })
})

const dbPath = () => join(dir, 'model-performance-dev.db')

const record = (overrides: Partial<PerformanceRecord> = {}): PerformanceRecord => ({
  startedAt: Date.now() - 1_000,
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

const window = { since: 0, until: Date.now() + 60_000 }

function seed(records: PerformanceRecord[] = [record()]): void {
  const store = new PerformanceStore({ dbPath: dbPath() })
  for (const item of records) store.enqueue(item)
  store.flush()
  store.close()
}

function seedMany(count: number): void {
  const store = new PerformanceStore({ dbPath: dbPath() })
  for (let i = 0; i < count; i += 1) store.enqueue(record({ startedAt: Date.now() - i * 1_000 }))
  store.flush()
  store.close()
}

/** 覆盖文件中段（fromFraction 到 2*fromFraction）：只取样第一行的 assertReadable 测不到。 */
function corruptRegion(path: string, fromFraction: number): void {
  const size = statSync(path).size
  const start = Math.floor(size * fromFraction)
  const length = Math.floor(size * fromFraction)
  const fd = openSync(path, 'r+')
  try {
    writeSync(fd, Buffer.alloc(length, 0x41), 0, length, start)
  } finally {
    closeSync(fd)
  }
}

describe('openPerformanceStoreReadOnly', () => {
  it('reads history from an existing store', () => {
    seed()
    const store = openPerformanceStoreReadOnly(dbPath())
    expect(store).not.toBeNull()
    expect(store?.list({ ...window, limit: 10 }).total).toBe(1)
    expect(store?.summary(window, 0, 0).totals.requests).toBe(1)
    store?.close()
  })

  it('returns null and creates nothing when the db file is missing', () => {
    expect(openPerformanceStoreReadOnly(dbPath())).toBeNull()
    expect(readdirSync(dir)).toEqual([])
  })

  it('rejects writes on a read-only store', () => {
    seed()
    const store = openPerformanceStoreReadOnly(dbPath())
    expect(() => store?.enqueue(record())).toThrow(/read-only/)
    expect(() => store?.deleteOlderThan(0)).toThrow(/read-only/)
    store?.close()
  })

  it('throws on a corrupt file and leaves it untouched', () => {
    writeFileSync(dbPath(), Buffer.alloc(4096, 0x41))
    expect(() => openPerformanceStoreReadOnly(dbPath())).toThrow()
    expect(readdirSync(dir)).toEqual(['model-performance-dev.db'])
  })
})

describe('LocalModelGatewayService.getQueryStore', () => {
  it('serves history without starting the gateway', () => {
    seed()
    const service = createLocalModelGatewayService()
    expect(service.getQueryStore()).not.toBeNull()
    expect(service.getStore()).toBeNull()
    expect(getActiveLocalModelGateway()).toBeNull()
    expect(service.getQueryStore()?.list({ ...window, limit: 10 }).total).toBe(1)
    void service.stop()
  })

  it('returns null and creates nothing when the db file is missing', () => {
    const service = createLocalModelGatewayService()
    expect(service.getQueryStore()).toBeNull()
    expect(readdirSync(dir)).toEqual([])
    void service.stop()
  })

  it('switches to the managed store after ensureStarted, then reopens read-only after stop', async () => {
    seed()
    const service = createLocalModelGatewayService()
    const readonly = service.getQueryStore()
    expect(readonly).not.toBeNull()

    const gateway = await service.ensureStarted()
    expect(gateway).not.toBeNull()
    expect(service.getQueryStore()).toBe(service.getStore())
    expect(service.getQueryStore()).not.toBe(readonly)

    await service.stop()
    expect(service.getStore()).toBeNull()
    const reopened = service.getQueryStore()
    expect(reopened).not.toBeNull()
    expect(reopened?.list({ ...window, limit: 10 }).total).toBe(1)
    void service.stop()
  })

  it('feeds summary/list handlers from history without the gateway', async () => {
    seed()
    const service = createLocalModelGatewayService()
    const summary = createPerformanceSummaryHandler({
      store: () => service.getQueryStore(),
      droppedCount: () => 0,
      observeFailuresCount: () => 0,
    })
    const list = createPerformanceListHandler({
      store: () => service.getQueryStore(),
      droppedCount: () => 0,
      observeFailuresCount: () => 0,
    })
    const summaryResult = (await summary(undefined as never, window)) as {
      totals: { requests: number }
    }
    const listResult = (await list(undefined as never, window)) as { total: number }
    expect(summaryResult.totals.requests).toBe(1)
    expect(listResult.total).toBe(1)
    expect(getActiveLocalModelGateway()).toBeNull()
    void service.stop()
  })
})

describe('corrupt store handling', () => {
  it('degrades to empty without throwing on a corrupt db', async () => {
    writeFileSync(dbPath(), Buffer.alloc(4096, 0x41))
    const service = createLocalModelGatewayService()
    expect(service.getQueryStore()).toBeNull()
    const summary = createPerformanceSummaryHandler({
      store: () => service.getQueryStore(),
      droppedCount: () => 0,
      observeFailuresCount: () => 0,
    })
    const result = (await summary(undefined as never, window)) as {
      totals: { requests: number }
    }
    expect(result.totals.requests).toBe(0)
    expect(readdirSync(dir)).toEqual(['model-performance-dev.db'])
    void service.stop()
  })

  it('falls back to empty when a store query throws', async () => {
    const failing = {
      list() {
        throw new Error('database disk image is malformed')
      },
      summary() {
        throw new Error('database disk image is malformed')
      },
    }
    const summary = createPerformanceSummaryHandler({
      store: () => failing as never,
      droppedCount: () => 0,
      observeFailuresCount: () => 0,
    })
    const list = createPerformanceListHandler({
      store: () => failing as never,
      droppedCount: () => 0,
      observeFailuresCount: () => 0,
    })
    const summaryResult = (await summary(undefined as never, window)) as {
      totals: { requests: number }
    }
    const listResult = (await list(undefined as never, window)) as { total: number }
    expect(summaryResult.totals.requests).toBe(0)
    expect(listResult.total).toBe(0)
  })

  it('self-heals a corrupt db by quarantining and rebuilding', async () => {
    writeFileSync(dbPath(), Buffer.alloc(4096, 0x41))
    const service = createLocalModelGatewayService()
    const gateway = await service.ensureStarted()
    expect(gateway).not.toBeNull()
    expect(gateway?.isRunning()).toBe(true)
    const files = readdirSync(dir)
    expect(files.some((name) => name.startsWith('model-performance-dev.db.corrupt-'))).toBe(true)
    expect(files).toContain('model-performance-dev.db')

    service.getStore()?.enqueue(record())
    service.getStore()?.flush()
    expect(service.getStore()?.list({ ...window, limit: 10 }).total).toBe(1)
    await service.stop()
  })

  it('self-heals a zero-byte db (missing table)', async () => {
    writeFileSync(dbPath(), Buffer.alloc(0))
    const service = createLocalModelGatewayService()
    const gateway = await service.ensureStarted()
    expect(gateway).not.toBeNull()
    expect(
      readdirSync(dir).some((name) => name.startsWith('model-performance-dev.db.corrupt-')),
    ).toBe(true)
    service.getStore()?.enqueue(record())
    service.getStore()?.flush()
    expect(service.getStore()?.list({ ...window, limit: 10 }).total).toBe(1)
    await service.stop()
  })

  it('bounds quarantine to the latest set', () => {
    for (let round = 0; round < 3; round += 1) {
      writeFileSync(dbPath(), Buffer.alloc(1024, 0x41))
      expect(quarantinePerformanceDb(dbPath())).toBe(true)
    }
    const quarantined = readdirSync(dir).filter((name) =>
      name.startsWith('model-performance-dev.db.corrupt-'),
    )
    expect(quarantined).toHaveLength(1)
  })

  it('self-heals deep page corruption that assertReadable misses', async () => {
    seedMany(5_000)
    const raw = new Database(dbPath())
    raw.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    raw.close()
    corruptRegion(dbPath(), 0.3)
    const probe = openPerformanceStoreReadOnly(dbPath())
    expect(probe).not.toBeNull()
    expect(() => probe?.assertIntegrity()).toThrow()
    probe?.close()

    const service = createLocalModelGatewayService()
    const gateway = await service.ensureStarted()
    expect(gateway).not.toBeNull()
    expect(
      readdirSync(dir).some((name) => name.startsWith('model-performance-dev.db.corrupt-')),
    ).toBe(true)
    service.getStore()?.enqueue(record())
    service.getStore()?.flush()
    expect(service.getStore()?.list({ ...window, limit: 10 }).total).toBe(1)
    await service.stop()
  })

  it('classifies only unusable errors as self-heal triggers', () => {
    expect(isPerformanceDbUnusable({ code: 'SQLITE_NOTADB' })).toBe(true)
    expect(isPerformanceDbUnusable({ code: 'SQLITE_CORRUPT' })).toBe(true)
    expect(isPerformanceDbUnusable(new PerformanceDbCorruptError('integrity failed'))).toBe(true)
    expect(
      isPerformanceDbUnusable({
        code: 'SQLITE_ERROR',
        message: 'no such table: performance_records',
      }),
    ).toBe(true)
    expect(isPerformanceDbUnusable({ code: 'SQLITE_BUSY', message: 'database is locked' })).toBe(
      false,
    )
    expect(
      isPerformanceDbUnusable({ code: 'SQLITE_CANTOPEN', message: 'unable to open database file' }),
    ).toBe(false)
    expect(isPerformanceDbUnusable(new Error('EACCES: permission denied'))).toBe(false)
  })
})
