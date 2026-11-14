import { Database } from 'bun:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  decompressorFor,
  LocalModelGateway,
  matchesNoProxy,
  resolveProxy,
} from '../../../src/local-model-gateway/gateway'
import {
  endpointClassForPath,
  parseRequestMeta,
  StreamObserver,
} from '../../../src/model-performance/parse'
import { PerformanceStore } from '../../../src/model-performance/store'
import type { PerformanceRecord } from '../../../src/model-performance/types'
import { resolveDeepSeekHarnessProviderId } from '../../../src/runtime/deepseekharness/config'
import { mergeLoopbackNoProxy } from '../../../src/services/session-environment'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'performance-test-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('parseRequestMeta', () => {
  it('parses a complete JSON body', () => {
    const bytes = new TextEncoder().encode(JSON.stringify({ model: 'gpt-x', stream: true }))
    expect(parseRequestMeta(bytes)).toEqual({ model: 'gpt-x', stream: true })
  })

  it('falls back to prefix extraction for a truncated body', () => {
    const prefix = `{"model":"claude-y","messages":[{"role":"user","content":"${'a'.repeat(50)}`
    expect(parseRequestMeta(new TextEncoder().encode(prefix))).toEqual({
      model: 'claude-y',
      stream: null,
    })
  })

  it('classifies model endpoints', () => {
    expect(endpointClassForPath('/v1/messages')).toBe('anthropic.messages')
    expect(endpointClassForPath('/v1/chat/completions')).toBe('openai.chat')
    expect(endpointClassForPath('/v1/responses')).toBe('openai.responses')
    expect(endpointClassForPath('/v1/models')).toBe('other')
    // token 计数不是生成调用
    expect(endpointClassForPath('/v1/messages/count_tokens')).toBe('other')
  })
})

describe('StreamObserver', () => {
  const sse = (events: unknown[]) =>
    new TextEncoder().encode(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join(''))

  it('tracks anthropic first event and usage', () => {
    const observer = new StreamObserver({ modelApi: 'anthropic.messages' })
    observer.push(
      sse([
        { type: 'message_start', message: { model: 'claude-x', usage: { input_tokens: 12 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } },
        { type: 'message_delta', usage: { output_tokens: 5 } },
      ]),
    )
    const result = observer.finish()
    expect(result.firstModelEventAt).not.toBeNull()
    expect(result.responseModel).toBe('claude-x')
    expect(result.inputTokens).toBe(12)
    expect(result.outputTokens).toBe(5)
  })

  it('prefers the final cumulative output tokens over message_start 0', () => {
    const observer = new StreamObserver({ modelApi: 'anthropic.messages' })
    observer.push(
      sse([
        {
          type: 'message_start',
          message: { model: 'm', usage: { input_tokens: 66, output_tokens: 0 } },
        },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hi' } },
        { type: 'message_delta', usage: { input_tokens: 2, output_tokens: 44 } },
      ]),
    )
    const result = observer.finish()
    expect(result.outputTokens).toBe(44)
    expect(result.inputTokens).toBe(66)
  })

  it('ignores envelope-only events and detects stream errors', () => {
    const observer = new StreamObserver({ modelApi: 'openai.chat' })
    observer.push(sse([{ choices: [{ delta: { role: 'assistant' } }] }]))
    expect(observer.finish().firstModelEventAt).toBeNull()

    const errored = new StreamObserver({ modelApi: 'openai.chat' })
    errored.push(sse([{ error: { type: 'overloaded_error' } }]))
    expect(errored.finish().errorClass).toBe('overloaded_error')
  })

  it('records content_filter from streaming and non-streaming openai.chat payloads', () => {
    const streamed = new StreamObserver({ modelApi: 'openai.chat' })
    streamed.push(
      sse([
        {
          choices: [{ delta: { content: 'blocked' }, finish_reason: 'content_filter' }],
        },
      ]),
    )
    const streamedResult = streamed.finish()
    expect(streamedResult.errorClass).toBe('content_filter')
    expect(streamedResult.terminalSeen).toBe(true)

    const nonStream = new StreamObserver({ modelApi: 'openai.chat' })
    nonStream.push(
      new TextEncoder().encode(
        JSON.stringify({
          choices: [{ finish_reason: 'content_filter', message: { content: 'blocked' } }],
        }),
      ),
    )
    expect(nonStream.finish().errorClass).toBe('content_filter')
  })

  it('treats error:null as absent and still records the first event', () => {
    const observer = new StreamObserver({ modelApi: 'openai.chat' })
    observer.push(sse([{ error: null, choices: [{ delta: { content: 'hi' } }] }]))
    const result = observer.finish()
    expect(result.errorClass).toBeNull()
    expect(result.firstModelEventAt).not.toBeNull()
  })

  it('treats response.custom_tool_call_input.delta as visible output', () => {
    const observer = new StreamObserver({ modelApi: 'openai.responses' })
    observer.push(
      sse([
        { type: 'response.reasoning_summary_text.delta', delta: 'thinking' },
        { type: 'response.custom_tool_call_input.delta', delta: '{"path":"a"}' },
      ]),
    )
    const result = observer.finish()
    expect(result.firstModelEventAt).not.toBeNull()
    expect(result.firstOutputAt).not.toBeNull()
    expect(result.visibleOutputBytes).toBe(Buffer.byteLength('{"path":"a"}'))
  })

  it('does not count reasoning summary as visible output', () => {
    const observer = new StreamObserver({ modelApi: 'openai.responses' })
    observer.push(sse([{ type: 'response.reasoning_summary_text.delta', delta: 'thinking' }]))
    const result = observer.finish()
    expect(result.firstModelEventAt).not.toBeNull()
    expect(result.firstOutputAt).toBeNull()
    expect(result.visibleOutputBytes).toBe(0)
  })

  it('reads anthropic thinking_tokens from output_tokens_details', () => {
    const observer = new StreamObserver({ modelApi: 'anthropic.messages' })
    observer.push(
      sse([
        { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'why' } },
        {
          type: 'message_delta',
          usage: { output_tokens: 12, output_tokens_details: { thinking_tokens: 7 } },
        },
      ]),
    )
    const result = observer.finish()
    expect(result.reasoningTokens).toBe(7)
    expect(result.firstOutputAt).toBeNull()
  })

  it('reads openai.responses usage from response.completed', () => {
    const observer = new StreamObserver({ modelApi: 'openai.responses' })
    observer.push(
      sse([
        { type: 'response.output_text.delta', delta: 'x' },
        {
          type: 'response.completed',
          response: {
            model: 'gpt-5',
            usage: {
              input_tokens: 20,
              output_tokens: 7,
              input_tokens_details: { cached_tokens: 4 },
            },
          },
        },
      ]),
    )
    const result = observer.finish()
    expect(result.firstModelEventAt).not.toBeNull()
    expect(result.responseModel).toBe('gpt-5')
    expect(result.cacheReadTokens).toBe(4)
    expect(result.outputTokens).toBe(7)
  })
})

describe('proxy resolution', () => {
  it('matches no_proxy suffixes', () => {
    expect(matchesNoProxy('127.0.0.1', '80', '127.0.0.1,localhost')).toBe(true)
    expect(matchesNoProxy('api.example.com', '443', '.example.com')).toBe(true)
    expect(matchesNoProxy('api.other.com', '443', '.example.com')).toBe(false)
  })

  it('is direct when no proxy is configured and uses login env otherwise', () => {
    expect(resolveProxy(new URL('https://api.example.com/v1'), {}).mode).toBe('direct')
    expect(
      resolveProxy(new URL('https://api.example.com/v1'), { httpsProxy: 'http://127.0.0.1:7890' }),
    ).toMatchObject({ mode: 'http', source: 'login_env' })
    expect(
      resolveProxy(new URL('https://api.example.com/v1'), {
        httpsProxy: 'http://127.0.0.1:7890',
        noProxy: 'api.example.com',
      }).mode,
    ).toBe('direct')
  })
})

describe('response decompression', () => {
  it('maps every declared compression to a decompressor', () => {
    expect(decompressorFor('gzip')).not.toBeNull()
    expect(decompressorFor('deflate')).not.toBeNull()
    expect(decompressorFor('br')).not.toBeNull()
    expect(decompressorFor('zstd')).not.toBeNull()
    expect(decompressorFor('none')).toBeNull()
  })
})

describe('PerformanceStore', () => {
  const record = (overrides: Partial<PerformanceRecord>): PerformanceRecord => ({
    startedAt: 1_000,
    sessionId: 1,
    taskId: 2,
    agentId: 3,
    runtimeType: 'codex',
    providerId: 4,
    modelApi: 'openai.chat',
    requestedModel: 'gpt-x',
    responseModel: 'gpt-x',
    endpointClass: 'openai.chat',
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
    requestPath: '/v1/chat/completions',
    upstreamRequestId: null,
    timezone: 'UTC',
    ...overrides,
  })

  it('stores, summarizes, lists and deletes records', () => {
    const store = new PerformanceStore({ dbPath: join(dir, 'obs.db'), now: () => 2_000 })
    store.enqueue(record({}))
    store.enqueue(record({ outcome: 'httpError', httpStatus: 500 }))
    store.enqueue(record({ endpointClass: 'other', requestPath: '/v1/models', startedAt: 1_500 }))
    store.enqueue(record({ taskId: 99, startedAt: 20_000 }))

    const summary = store.summary({ since: 0, until: 10_000 }, 0, 0)
    expect(summary.totals.requests).toBe(2)
    expect(summary.totals.completed).toBe(1)
    expect(summary.firstModelEvent.sampleCount).toBe(1)
    expect(summary.traffic.requestBytes).toBe(2000)
    expect(summary.traffic.requestHeaderBytes).toBe(200)
    expect(summary.byModel).toHaveLength(1)
    expect(summary.byModel[0].requests).toBe(2)
    expect(summary.byModel[0].inputTokens).toBe(200)
    expect(summary.problemBreakdown).toEqual([{ outcome: 'httpError', errorClass: null, count: 1 }])
    expect(summary.totals.otherRequests).toBe(1)

    const listed = store.list({ since: 0, until: 10_000, limit: 10 })
    expect(listed.total).toBe(3)
    expect(listed.items).toHaveLength(3)

    // 数据生命周期与 Task 无关：删除 Task 不清理记录；只按保留期清理。
    expect(store.deleteOlderThan(2_000)).toBe(3)
    expect(store.list({ since: 0, until: 30_000, limit: 10 }).total).toBe(1)
    store.close()
  })

  it('adds new columns to an existing performance db', () => {
    const path = join(dir, 'migrate.db')
    const first = new PerformanceStore({ dbPath: path, now: () => 2_000 })
    first.close()
    const raw = new Database(path)
    for (const column of ['firstOutputEventMs', 'visibleOutputBytes', 'requestBodySentMs']) {
      raw.exec('ALTER TABLE performance_records DROP COLUMN ' + column)
    }
    raw.close()
    const upgraded = new PerformanceStore({ dbPath: path, now: () => 2_000 })
    upgraded.enqueue(record({ firstOutputEventMs: 40, requestBodySentMs: 25 }))
    upgraded.flush()
    const summary = upgraded.summary({ since: 0, until: 10_000 }, 0, 0)
    expect(summary.totals.requests).toBe(1)
    expect(summary.metrics.firstOutput.p50).toBe(40)
    expect(summary.metrics.requestBodySent.p50).toBe(25)
    upgraded.close()
  })

  it('aggregates visible speed, thinking share, cache hit and request sent', () => {
    const store = new PerformanceStore({ dbPath: join(dir, 'metrics.db'), now: () => 2_000 })
    store.enqueue(
      record({
        firstModelEventMs: 30,
        firstOutputEventMs: 40,
        totalMs: 100,
        outputTokens: 50,
        reasoningTokens: 20,
        visibleOutputBytes: 100,
        requestBodySentMs: 25,
        cacheReadTokens: 30,
      }),
    )
    store.flush()
    const summary = store.summary({ since: 0, until: 10_000 }, 0, 0)
    expect(summary.metrics.firstOutput.p50).toBe(40)
    expect(summary.metrics.requestTotal.p50).toBe(100)
    expect(summary.metrics.requestBodySent.p50).toBe(25)
    expect(summary.metrics.visibleTokens.p50).toBe(30)
    expect(summary.metrics.visibleTokensPerSecond).toBe(500)
    expect(summary.metrics.thinkingShare).toBeCloseTo(0.4)
    expect(summary.metrics.cacheHitRate).toBeCloseTo(0.3)
    expect(summary.tokens).toMatchObject({
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 20,
      visibleTokens: 30,
      cacheReadTokens: 30,
    })
    expect(summary.byModel[0].metrics.firstOutput.p50).toBe(40)
    store.close()
  })

  it('buckets the trend by local day instead of by milliseconds', () => {
    const store = new PerformanceStore({ dbPath: join(dir, 'trend.db'), now: () => 2_000 })
    const base = 1_700_000_000_000
    store.enqueue(record({ startedAt: base }))
    store.enqueue(record({ startedAt: base + 135 }))
    store.enqueue(record({ startedAt: base + 900 }))
    const summary = store.summary({ since: 0, until: 9_999_999_999_999, bucket: 'day' }, 0, 0)
    expect(summary.trend).toHaveLength(1)
    expect(summary.trend[0].requests).toBe(3)
    store.close()
  })

  it('aggregates input tokens and problem breakdown including cancelled', () => {
    const store = new PerformanceStore({ dbPath: join(dir, 'breakdown.db'), now: () => 2_000 })
    store.enqueue(record({ inputTokens: 100, outputTokens: 10, outcome: 'completed' }))
    store.enqueue(
      record({
        inputTokens: 200,
        outcome: 'httpError',
        httpStatus: 500,
        errorClass: 'overloaded_error',
      }),
    )
    store.enqueue(record({ inputTokens: 300, outcome: 'cancelled', errorClass: null }))
    store.enqueue(record({ inputTokens: 400, outcome: 'networkError', errorClass: 'AbortError' }))

    const summary = store.summary({ since: 0, until: 10_000 }, 0, 0)
    expect(summary.byModel).toHaveLength(1)
    expect(summary.byModel[0].inputTokens).toBe(1000)
    expect(summary.problemBreakdown).toHaveLength(3)
    expect(summary.problemBreakdown).toContainEqual({
      outcome: 'httpError',
      errorClass: 'overloaded_error',
      count: 1,
    })
    expect(summary.problemBreakdown).toContainEqual({
      outcome: 'cancelled',
      errorClass: null,
      count: 1,
    })
    expect(summary.problemBreakdown).toContainEqual({
      outcome: 'networkError',
      errorClass: 'AbortError',
      count: 1,
    })
    store.close()
  })

  it('filters list by modelOnly/problemOnly and matches the effective model on the byModel key', () => {
    const store = new PerformanceStore({ dbPath: join(dir, 'filter.db'), now: () => 2_000 })
    store.enqueue(record({ outcome: 'completed' }))
    store.enqueue(record({ outcome: 'cancelled', errorClass: null }))
    store.enqueue(
      record({
        endpointClass: 'other',
        requestedModel: null,
        responseModel: null,
        requestPath: '/v1/files',
      }),
    )
    // requestedModel 为空时 byModel key 取 responseModel（P6）
    store.enqueue(record({ providerId: 9, requestedModel: null, responseModel: 'resp-only' }))
    // providerId 为空时 byModel key 以空串前缀编码
    store.enqueue(
      record({ providerId: null, requestedModel: null, responseModel: 'null-provider' }),
    )

    expect(store.list({ since: 0, until: 10_000, limit: 10 }).total).toBe(5)

    const modelOnly = store.list({ since: 0, until: 10_000, limit: 10, modelOnly: true })
    expect(modelOnly.total).toBe(4)

    const problemOnly = store.list({ since: 0, until: 10_000, limit: 10, problemOnly: true })
    expect(problemOnly.total).toBe(1)
    expect(problemOnly.items[0].outcome).toBe('cancelled')

    expect(
      store.list({ since: 0, until: 10_000, limit: 10, modelOnly: true, problemOnly: true }).total,
    ).toBe(1)

    // P6：模型详情按聚合 key 匹配，requestedModel 为空也能查到
    const fallback = store.list({ since: 0, until: 10_000, limit: 10, modelKey: '9|resp-only' })
    expect(fallback.total).toBe(1)
    expect(fallback.items[0].responseModel).toBe('resp-only')

    const nullProvider = store.list({
      since: 0,
      until: 10_000,
      limit: 10,
      modelKey: '|null-provider',
    })
    expect(nullProvider.total).toBe(1)
    expect(nullProvider.items[0].providerId).toBeNull()

    // 非模型行的 key（两者皆空）不会与模型行混淆
    expect(
      store.list({ since: 0, until: 10_000, limit: 10, modelKey: '4|gpt-x', modelOnly: true })
        .total,
    ).toBe(2)
    store.close()
  })
})

describe('LocalModelGateway', () => {
  it('proxies a streaming attempt and records metadata', async () => {
    let seenPath = ''
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        seenPath = new URL(request.url).pathname
        await request.text()
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const encode = (value: string) => new TextEncoder().encode(value)
              controller.enqueue(
                encode('data: {"choices":[{"delta":{"content":"he"}}],"model":"gpt-x"}\n\n'),
              )
              controller.enqueue(
                encode(
                  'data: {"choices":[{"delta":{"content":"llo"}}],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\n',
                ),
              )
              controller.enqueue(encode('data: [DONE]\n\n'))
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const store = new PerformanceStore({ dbPath: join(dir, 'gw.db') })
    const gateway = new LocalModelGateway({ store, now: () => Date.now() })
    await gateway.start()
    try {
      const registered = gateway.registerSession({
        targetBaseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        sessionId: 7,
        taskId: 8,
        agentId: 9,
        runtimeType: 'codex',
        providerId: 3,
        modelApi: 'openai.chat',
        proxy: {},
      })
      expect(registered).not.toBeNull()
      const response = await fetch(`${registered?.rewrittenBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-x', stream: true }),
      })
      expect(response.status).toBe(200)
      await response.text()
      expect(seenPath).toBe('/v1/chat/completions')

      const listed = store.list({ since: 0, until: Date.now() + 1_000, limit: 10 })
      expect(listed.total).toBe(1)
      const stored = listed.items[0]
      expect(stored.endpointClass).toBe('openai.chat')
      expect(stored.requestedModel).toBe('gpt-x')
      expect(stored.isStream).toBe(true)
      expect(stored.outcome).toBe('completed')
      expect(stored.inputTokens).toBe(10)
      expect(stored.outputTokens).toBe(2)
      expect(stored.responseBytes).toBeGreaterThan(0)
      expect(stored.requestBytes).toBeGreaterThan(0)
    } finally {
      await gateway.stop()
      store.close()
      await upstream.stop(true)
    }
  })

  it('infers isStream from an SSE response when the request body is too large to parse', async () => {
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        await request.text()
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'),
              )
              controller.close()
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        )
      },
    })
    const store = new PerformanceStore({ dbPath: join(dir, 'large.db') })
    const gateway = new LocalModelGateway({ store, now: () => Date.now() })
    await gateway.start()
    try {
      const registered = gateway.registerSession({
        targetBaseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        sessionId: 11,
        taskId: 12,
        agentId: 13,
        runtimeType: 'claude',
        providerId: 1,
        modelApi: 'openai.chat',
        proxy: {},
      })
      expect(registered).not.toBeNull()
      const padding = 'x'.repeat(80_000)
      const response = await fetch(`${registered?.rewrittenBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'gpt-x',
          messages: [{ role: 'user', content: padding }],
          stream: true,
        }),
        duplex: 'half',
      } as RequestInit)
      await response.text()
      const stored = store.list({ since: 0, until: Date.now() + 1_000, limit: 10 }).items[0]
      expect(stored.isStream).toBe(true)
      expect(stored.requestBytes).toBeGreaterThan(80_000)
    } finally {
      await gateway.stop()
      store.close()
      await upstream.stop(true)
    }
  })

  it('does not register when the gateway is stopped', () => {
    const store = new PerformanceStore({ dbPath: join(dir, 'off.db') })
    const gateway = new LocalModelGateway({ store })
    expect(
      gateway.registerSession({
        targetBaseUrl: 'https://api.example.com/v1',
        sessionId: 1,
        taskId: 1,
        agentId: 1,
        runtimeType: 'codex',
        providerId: null,
        modelApi: null,
        proxy: {},
      }),
    ).toBeNull()
    store.close()
  })

  it('records httpError for an upstream 500 response', async () => {
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('nope', { status: 500 }),
    })
    const store = new PerformanceStore({ dbPath: join(dir, 'err.db') })
    const gateway = new LocalModelGateway({ store, now: () => Date.now() })
    await gateway.start()
    try {
      const registered = gateway.registerSession({
        targetBaseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        sessionId: 1,
        taskId: 1,
        agentId: 1,
        runtimeType: 'codex',
        providerId: null,
        modelApi: 'openai.chat',
        proxy: {},
      })
      const response = await fetch(`${registered?.rewrittenBaseUrl}/chat/completions`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      })
      expect(response.status).toBe(500)
      await response.text()
      const listed = store.list({ since: 0, until: Date.now() + 1_000, limit: 10 })
      expect(listed.items[0].outcome).toBe('httpError')
      expect(listed.items[0].httpStatus).toBe(500)
    } finally {
      await gateway.stop()
      store.close()
      await upstream.stop(true)
    }
  })

  it('forwards a body larger than the parse buffer without dropping bytes', async () => {
    let received = 0
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        received = (await request.text()).length
        return new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    const store = new PerformanceStore({ dbPath: join(dir, 'big.db') })
    const gateway = new LocalModelGateway({ store, now: () => Date.now() })
    await gateway.start()
    try {
      const registered = gateway.registerSession({
        targetBaseUrl: `http://127.0.0.1:${upstream.port}/v1`,
        sessionId: 1,
        taskId: 1,
        agentId: 1,
        runtimeType: 'codex',
        providerId: null,
        modelApi: 'openai.chat',
        proxy: {},
      })
      const padding = 'x'.repeat(70 * 1024)
      const body = JSON.stringify({
        model: 'gpt-big',
        stream: false,
        messages: [{ role: 'user', content: padding }],
      })
      const response = await fetch(`${registered?.rewrittenBaseUrl}/chat/completions`, {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json' },
      })
      expect(response.status).toBe(200)
      await response.text()
      expect(received).toBe(body.length)
      const listed = store.list({ since: 0, until: Date.now() + 1_000, limit: 10 })
      expect(listed.total).toBe(1)
      expect(listed.items[0].requestedModel).toBe('gpt-big')
    } finally {
      await gateway.stop()
      store.close()
      await upstream.stop(true)
    }
  })
})

describe('loopback NO_PROXY', () => {
  it('merges loopback entries with the login env value', () => {
    const merged = mergeLoopbackNoProxy('example.com,127.0.0.1')
    expect(merged.split(',')).toContain('example.com')
    expect(merged.split(',')).toContain('127.0.0.1')
    expect(merged.split(',')).toContain('localhost')
    expect(merged.split(',')).toContain('::1')
    expect(mergeLoopbackNoProxy(undefined).split(',')).toContain('127.0.0.1')
  })
})

describe('DeepSeek official route', () => {
  it('decides on the selected protocol original base URL after rewrite', () => {
    expect(
      resolveDeepSeekHarnessProviderId({
        baseURL: 'http://127.0.0.1:1234/token/anthropic',
        originalBaseURL: 'https://api.deepseek.com/anthropic',
      }),
    ).toBe('deepseek-official')
    expect(
      resolveDeepSeekHarnessProviderId({
        baseURL: 'http://127.0.0.1:1234/token/v1',
        originalBaseURL: 'https://example.example/v1',
      }),
    ).toBe('beecodeai-runtime')
  })
})
