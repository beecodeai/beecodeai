import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildApp } from '../src/app-builder'
import { createLocalModelGatewayService } from '../src/local-model-gateway/service'
import { PerformanceStore } from '../src/model-performance/store'
import type { PerformanceRecord } from '../src/model-performance/types'
import { createRouter } from '../src/router-setup'
import { SessionRegistry } from '../src/session/registry'

const computerId = 1
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const authorization = `Computer ${computerToken}`

let dir: string
let previousDir: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'performance-http-'))
  previousDir = process.env.BEECODEAI_DIR
  process.env.BEECODEAI_DIR = dir
})

afterEach(() => {
  if (previousDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDir
  rmSync(dir, { recursive: true, force: true })
})

const dbPath = () => join(dir, 'model-performance-dev.db')

const record = (): PerformanceRecord => ({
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
})

function seed(): void {
  const store = new PerformanceStore({ dbPath: dbPath() })
  store.enqueue(record())
  store.flush()
  store.close()
}

function createApp(service: ReturnType<typeof createLocalModelGatewayService>) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  return buildApp({
    registry,
    router: createRouter({
      performance: {
        store: () => service.getQueryStore(),
        droppedCount: () => 0,
        observeFailuresCount: () => 0,
      },
    }),
    instanceId: 'instance-performance-http',
    getComputerConfig: () => ({
      computerId,
      serverUrl: 'https://server.example.test',
      computerToken,
    }),
  })
}

async function callSummary(app: ReturnType<typeof buildApp>): Promise<Response> {
  return app.request('/api/daemon/runtime/modelPerformanceSummary', {
    method: 'POST',
    headers: { authorization, 'content-type': 'application/json' },
    body: JSON.stringify({ since: 0, until: Date.now() + 60_000 }),
  })
}

describe('Daemon performance HTTP API', () => {
  it('returns history over the real route without starting the gateway', async () => {
    seed()
    const service = createLocalModelGatewayService()
    const app = createApp(service)
    const response = await callSummary(app)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { totals: { requests: number } }
    expect(body.totals.requests).toBe(1)
    await service.stop()
  })

  it('returns an empty summary (200) when the db file is missing', async () => {
    const service = createLocalModelGatewayService()
    const app = createApp(service)
    const response = await callSummary(app)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { totals: { requests: number } }
    expect(body.totals.requests).toBe(0)
    await service.stop()
  })

  it('returns an empty summary (200) instead of a 500 on a corrupt db', async () => {
    writeFileSync(dbPath(), Buffer.alloc(4096, 0x41))
    const service = createLocalModelGatewayService()
    const app = createApp(service)
    const response = await callSummary(app)
    expect(response.status).toBe(200)
    const body = (await response.json()) as { totals: { requests: number } }
    expect(body.totals.requests).toBe(0)
    await service.stop()
  })
})
