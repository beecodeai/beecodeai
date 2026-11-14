import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliCompressSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LocalModelGateway, resolveProxy } from '../../../src/local-model-gateway/gateway'
import { createLocalModelGatewayService } from '../../../src/local-model-gateway/service'
import { createDroppedCounter, PerformanceStore } from '../../../src/model-performance/store'
import type { PerformanceModelApi, PerformanceRecord } from '../../../src/model-performance/types'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'performance-proxy-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function nonLoopbackIpv4(): string | null {
  for (const infos of Object.values(networkInterfaces())) {
    for (const info of infos ?? []) {
      if (info.family === 'IPv4' && !info.internal) return info.address
    }
  }
  return null
}

describe('LocalModelGateway proxy contract', () => {
  it('routes a non-loopback target through the configured proxy', async () => {
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        await request.text()
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    let proxyHits = 0
    const proxy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        proxyHits += 1
        return fetch(`http://127.0.0.1:${upstream.port}/v1/chat/completions`, {
          method: 'POST',
          headers: request.headers,
          body: await request.text(),
        })
      },
    })
    const store = new PerformanceStore({ dbPath: join(dir, 'proxy.db') })
    const gateway = new LocalModelGateway({ store, now: () => Date.now() })
    await gateway.start()
    try {
      const registered = gateway.registerSession({
        // 非回环 host：直连 DNS 解析失败，只有代理可达。
        targetBaseUrl: 'http://fake-upstream.invalid/v1',
        sessionId: 1,
        taskId: 1,
        agentId: 1,
        runtimeType: 'codex',
        providerId: null,
        modelApi: 'openai.chat',
        proxy: { httpProxy: `http://127.0.0.1:${proxy.port}` },
      })
      const response = await fetch(`${registered?.rewrittenBaseUrl}/chat/completions`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      })
      await response.text()
      expect(proxyHits).toBeGreaterThan(0)
      const listed = store.list({ since: 0, until: Date.now() + 1_000, limit: 10 })
      expect(listed.items[0].outcome).toBe('completed')
      expect(listed.items[0].proxyMode).toBe('http')
    } finally {
      await gateway.stop()
      store.close()
      await proxy.stop(true)
      await upstream.stop(true)
    }
  })

  it('fails instead of silently falling back to direct when the proxy is unreachable', async () => {
    const ip = nonLoopbackIpv4()
    if (!ip) {
      expect(ip).toBeNull()
      return
    }
    // 目标经非回环地址直连可达；代理不可达 ⇒ 必须失败，不能静默直连。
    const upstream = Bun.serve({
      hostname: '0.0.0.0',
      port: 0,
      fetch: async (request) => {
        await request.text()
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      },
    })
    const store = new PerformanceStore({ dbPath: join(dir, 'nofallback.db') })
    const gateway = new LocalModelGateway({ store, now: () => Date.now() })
    await gateway.start()
    try {
      const registered = gateway.registerSession({
        targetBaseUrl: `http://${ip}:${upstream.port}/v1`,
        sessionId: 1,
        taskId: 1,
        agentId: 1,
        runtimeType: 'codex',
        providerId: null,
        modelApi: 'openai.chat',
        proxy: { httpProxy: 'http://127.0.0.1:1' },
      })
      const response = await fetch(`${registered?.rewrittenBaseUrl}/chat/completions`, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
      })
      expect(response.status).toBe(502)
      const listed = store.list({ since: 0, until: Date.now() + 1_000, limit: 10 })
      expect(listed.items[0].outcome).toBe('networkError')
      expect(listed.items[0].proxyMode).toBe('http')
    } finally {
      await gateway.stop()
      store.close()
      await upstream.stop(true)
    }
  })

  it('keeps the loopback target direct via NO_PROXY', () => {
    expect(
      resolveProxy(new URL('http://127.0.0.1:1234/v1'), {
        httpProxy: 'http://127.0.0.1:7890',
        noProxy: '127.0.0.1,localhost,::1',
      }),
    ).toMatchObject({ mode: 'direct', source: 'no_proxy', proxyUrl: null })
  })
})

describe('LocalModelGatewayService lazy start', () => {
  it('creates nothing until ensureStarted, is single-flight, closes on stop', async () => {
    const previous = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dir
    try {
      const service = createLocalModelGatewayService()
      expect(service.getStore()).toBeNull()
      expect(service.getDroppedCount()).toBe(0)
      const [first, second] = await Promise.all([service.ensureStarted(), service.ensureStarted()])
      expect(first).not.toBeNull()
      expect(first).toBe(second)
      expect(service.getStore()).not.toBeNull()
      expect(first?.isRunning()).toBe(true)
      await service.stop()
      expect(service.getStore()).toBeNull()
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previous
    }
  })

  it('restarts after stop, reopens the same db and keeps earlier records', async () => {
    const previous = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = dir
    try {
      const service = createLocalModelGatewayService()
      const first = await service.ensureStarted()
      expect(first).not.toBeNull()
      const record = {
        // 必须落在保留期内：重启时 purge() 会清掉超期记录。
        startedAt: Date.now() - 1_000,
        sessionId: 1,
        taskId: 1,
        agentId: 1,
        runtimeType: 'claude',
        providerId: 1,
        modelApi: 'anthropic.messages',
        requestedModel: 'deepseek-v4-flash',
        responseModel: 'deepseek-v4-flash',
        endpointClass: 'anthropic.messages' as const,
        isStream: true,
        upstreamHeadersMs: 1,
        firstBodyByteMs: 2,
        firstModelEventMs: 3,
        firstOutputEventMs: 4,
        generationMs: 4,
        totalMs: 5,
        streamGapMaxMs: 0,
        outcome: 'completed' as const,
        httpStatus: 200,
        errorClass: null,
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        visibleOutputBytes: 10,
        requestBodySentMs: 2,
        requestBytes: 10,
        responseBytes: 10,
        requestHeaderBytes: 1,
        responseHeaderBytes: 1,
        responseCompression: 'none' as const,
        proxyMode: 'direct' as const,
        proxySource: 'none',
        requestPath: '/v1/messages',
        upstreamRequestId: null,
        timezone: 'Asia/Shanghai',
      }
      service.getStore()?.enqueue(record)
      service.getStore()?.flush()
      await service.stop()
      expect(service.getStore()).toBeNull()

      const second = await service.ensureStarted()
      expect(second).not.toBeNull()
      expect(second).not.toBe(first)
      expect(second?.isRunning()).toBe(true)
      const persisted = service
        .getStore()
        ?.list({ since: 0, until: Date.now() + 60_000, limit: 10 })
      expect(persisted?.total).toBe(1)
      await service.stop()
    } finally {
      if (previous === undefined) delete process.env.BEECODEAI_DIR
      else process.env.BEECODEAI_DIR = previous
    }
  })
})

describe('LocalModelGateway privacy canary', () => {
  it('does not persist API keys, authorization headers or bodies', async () => {
    const upstream = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (request) => {
        await request.text()
        return new Response('{}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      },
    })
    const store = new PerformanceStore({ dbPath: join(dir, 'privacy.db') })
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
      const secret = 'TEST_ONLY_FAKE_secret'
      await fetch(`${registered?.rewrittenBaseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
        body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'CANARY_BODY' }] }),
      }).then((response) => response.text())

      const listed = store.list({ since: 0, until: Date.now() + 1_000, limit: 10 })
      const serialized = JSON.stringify(listed.items)
      expect(serialized).not.toContain(secret)
      expect(serialized).not.toContain('CANARY_BODY')
      const raw = readFileSync(join(dir, 'privacy.db')).toString('latin1')
      expect(raw).not.toContain(secret)
      expect(raw).not.toContain('CANARY_BODY')
    } finally {
      await gateway.stop()
      store.close()
      await upstream.stop(true)
    }
  })
})

describe('LocalModelGateway outcome classification (proposal §2.3/§2.4)', () => {
  const encoder = new TextEncoder()
  const SSE = { 'content-type': 'text/event-stream' }

  // 可手动开关的上游 body；用于模拟「发完终止事件后不关连接」。
  function gated(options: { status?: number; contentType?: string; initial?: string } = {}) {
    let controller: ReadableStreamDefaultController<Uint8Array> | null = null
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c
        if (options.initial) c.enqueue(encoder.encode(options.initial))
      },
    })
    return {
      response: new Response(stream, {
        status: options.status ?? 200,
        headers: { 'content-type': options.contentType ?? 'text/event-stream' },
      }),
      close: () => {
        try {
          controller?.close()
        } catch {
          // already cancelled/closed
        }
      },
    }
  }

  async function setup(options: {
    modelApi?: PerformanceModelApi | null
    path?: string
    noResponseTimeoutMs?: number
    upstreamFetch: (request: Request) => Response | Promise<Response>
  }) {
    const upstream = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: options.upstreamFetch })
    const store = new PerformanceStore({ dbPath: join(dir, `case-${randomUUID()}.db`) })
    const observeFailures = createDroppedCounter()
    const gateway = new LocalModelGateway({
      store,
      now: () => Date.now(),
      observeFailures,
      ...(options.noResponseTimeoutMs === undefined
        ? {}
        : { noResponseTimeoutMs: options.noResponseTimeoutMs }),
    })
    await gateway.start()
    const registered = gateway.registerSession({
      targetBaseUrl: `http://127.0.0.1:${upstream.port}/v1`,
      sessionId: 1,
      taskId: 1,
      agentId: 1,
      runtimeType: 'codex',
      providerId: 1,
      modelApi: options.modelApi === undefined ? 'openai.chat' : options.modelApi,
      proxy: {},
    })
    if (!registered) throw new Error('gateway registration failed')
    const url = registered.rewrittenBaseUrl + (options.path ?? '/chat/completions')
    const read = async (): Promise<PerformanceRecord> => {
      const deadline = Date.now() + 3_000
      while (Date.now() < deadline) {
        const listed = store.list({ since: 0, until: Date.now() + 60_000, limit: 10 })
        if (listed.total > 0) return listed.items[0]
        await Bun.sleep(10)
      }
      throw new Error('outcome record not written within 3s')
    }
    const cleanup = async () => {
      await gateway.stop()
      store.close()
      await upstream.stop(true)
    }
    return { gateway, store, url, read, cleanup, observeFailures }
  }

  // 模拟 DSH：读到目标事件后主动 abort，不等上游关连接。
  async function abortAfter(url: string, condition: (text: string) => boolean) {
    const client = new AbortController()
    const response = await fetch(url, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
      signal: client.signal,
    })
    const reader = response.body?.getReader()
    const decoder = new TextDecoder()
    let text = ''
    if (reader) {
      try {
        while (!condition(text)) {
          const next = await reader.read()
          if (next.done) break
          text += decoder.decode(next.value, { stream: true })
        }
      } catch {
        // abort/stream error
      }
    }
    client.abort()
    try {
      await reader?.cancel()
    } catch {
      // already gone
    }
    return text
  }

  async function readAll(url: string) {
    const response = await fetch(url, {
      method: 'POST',
      body: '{}',
      headers: { 'content-type': 'application/json' },
    })
    const text = await response.text()
    return { status: response.status, text }
  }

  it('1. [DONE] then client aborts with upstream held open => completed', async () => {
    const gate = gated({ initial: 'data: [DONE]\n\n' })
    const harness = await setup({ upstreamFetch: () => gate.response })
    try {
      await abortAfter(harness.url, (text) => text.includes('[DONE]'))
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.errorClass).toBeNull()
      expect(record.httpStatus).toBe(200)
    } finally {
      gate.close()
      await harness.cleanup()
    }
  })

  it('2. [DONE] then upstream closes cleanly => completed (no-op positive)', async () => {
    const harness = await setup({
      upstreamFetch: () => new Response('data: [DONE]\n\n', { status: 200, headers: SSE }),
    })
    try {
      const { status } = await readAll(harness.url)
      expect(status).toBe(200)
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.errorClass).toBeNull()
    } finally {
      await harness.cleanup()
    }
  })

  it('3. no terminal event then client aborts mid-stream => cancelled', async () => {
    const gate = gated({ initial: 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' })
    const harness = await setup({ upstreamFetch: () => gate.response })
    try {
      await abortAfter(harness.url, (text) => text.includes('partial'))
      const record = await harness.read()
      expect(record.outcome).toBe('cancelled')
      expect(record.errorClass).toBeNull()
    } finally {
      gate.close()
      await harness.cleanup()
    }
  })

  it('4. choices[].finish_reason then client aborts => completed', async () => {
    const gate = gated({
      initial: 'data: {"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}\n\n',
    })
    const harness = await setup({ upstreamFetch: () => gate.response })
    try {
      await abortAfter(harness.url, (text) => text.includes('finish_reason'))
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.errorClass).toBeNull()
    } finally {
      gate.close()
      await harness.cleanup()
    }
  })

  it('4b. openai.chat finish_reason=content_filter (streaming) => contentFilter/null', async () => {
    const harness = await setup({
      upstreamFetch: async () =>
        new Response(
          'data: {"choices":[{"delta":{"content":"blocked"},"finish_reason":"content_filter"}]}\n\ndata: [DONE]\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    })
    try {
      await readAll(harness.url)
      const record = await harness.read()
      expect(record.outcome).toBe('contentFilter')
      expect(record.errorClass).toBeNull()
    } finally {
      await harness.cleanup()
    }
  })

  it('4c. openai.chat finish_reason=content_filter (non-stream) => contentFilter/null', async () => {
    const harness = await setup({
      upstreamFetch: async () =>
        new Response(
          JSON.stringify({
            choices: [{ finish_reason: 'content_filter', message: { content: 'blocked' } }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    try {
      await readAll(harness.url)
      const record = await harness.read()
      expect(record.outcome).toBe('contentFilter')
      expect(record.errorClass).toBeNull()
    } finally {
      await harness.cleanup()
    }
  })

  it('5. anthropic message_stop then client aborts => completed', async () => {
    const gate = gated({ initial: 'data: {"type":"message_stop"}\n\n' })
    const harness = await setup({
      modelApi: 'anthropic.messages',
      path: '/messages',
      upstreamFetch: () => gate.response,
    })
    try {
      await abortAfter(harness.url, (text) => text.includes('message_stop'))
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.errorClass).toBeNull()
    } finally {
      gate.close()
      await harness.cleanup()
    }
  })

  it('6. responses response.completed then client aborts => completed', async () => {
    const gate = gated({ initial: 'data: {"type":"response.completed","response":{}}\n\n' })
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () => gate.response,
    })
    try {
      await abortAfter(harness.url, (text) => text.includes('response.completed'))
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.errorClass).toBeNull()
    } finally {
      gate.close()
      await harness.cleanup()
    }
  })

  it('7. upstream body errors mid-stream => networkError', async () => {
    const harness = await setup({
      upstreamFetch: () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode('data: {"choices":[{"delta":{"content":"x"}}]}\n\n'),
              )
              controller.error(new TypeError('upstream reset'))
            },
          }),
          { status: 200, headers: SSE },
        ),
    })
    try {
      await readAll(harness.url).catch(() => undefined)
      const record = await harness.read()
      expect(record.outcome).toBe('networkError')
      expect(record.errorClass).toBe('TypeError')
    } finally {
      await harness.cleanup()
    }
  })

  it('8. clean SSE EOF without terminal event => streamError/stream_closed', async () => {
    const harness = await setup({
      upstreamFetch: () =>
        new Response('data: {"choices":[{"delta":{"content":"x"}}]}\n\n', {
          status: 200,
          headers: SSE,
        }),
    })
    try {
      await readAll(harness.url)
      const record = await harness.read()
      expect(record.outcome).toBe('streamError')
      expect(record.errorClass).toBe('stream_closed')
    } finally {
      await harness.cleanup()
    }
  })

  it('9. upstream 500 with body read cleanly => httpError', async () => {
    const harness = await setup({
      upstreamFetch: () =>
        new Response('nope', { status: 500, headers: { 'content-type': 'text/plain' } }),
    })
    try {
      const { status } = await readAll(harness.url)
      expect(status).toBe(500)
      const record = await harness.read()
      expect(record.outcome).toBe('httpError')
      expect(record.httpStatus).toBe(500)
    } finally {
      await harness.cleanup()
    }
  })

  it('10. upstream 500 with body then client aborts => httpError', async () => {
    const gate = gated({ status: 500, contentType: 'text/plain', initial: 'nope' })
    const harness = await setup({ upstreamFetch: () => gate.response })
    try {
      await abortAfter(harness.url, (text) => text.includes('nope'))
      const record = await harness.read()
      expect(record.outcome).toBe('httpError')
      expect(record.httpStatus).toBe(500)
    } finally {
      gate.close()
      await harness.cleanup()
    }
  })

  it('11. SSE error event read cleanly => streamError', async () => {
    const harness = await setup({
      upstreamFetch: () =>
        new Response('data: {"error":{"type":"overloaded_error"}}\n\n', {
          status: 200,
          headers: SSE,
        }),
    })
    try {
      await readAll(harness.url)
      const record = await harness.read()
      expect(record.outcome).toBe('streamError')
      expect(record.errorClass).toBe('overloaded_error')
    } finally {
      await harness.cleanup()
    }
  })

  it('12a. no response headers, abort after threshold => timeout/no_response', async () => {
    const harness = await setup({
      noResponseTimeoutMs: 50,
      upstreamFetch: () => new Promise<Response>(() => {}),
    })
    try {
      const client = new AbortController()
      const pending = fetch(harness.url, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
        signal: client.signal,
      }).catch(() => undefined)
      await Bun.sleep(150)
      client.abort()
      await pending
      const record = await harness.read()
      expect(record.outcome).toBe('timeout')
      expect(record.errorClass).toBe('no_response')
      expect(record.httpStatus).toBeNull()
    } finally {
      await harness.cleanup()
    }
  })

  it('12b. no response headers, abort before threshold => cancelled', async () => {
    const harness = await setup({
      noResponseTimeoutMs: 5_000,
      upstreamFetch: () => new Promise<Response>(() => {}),
    })
    try {
      const client = new AbortController()
      const pending = fetch(harness.url, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json' },
        signal: client.signal,
      }).catch(() => undefined)
      await Bun.sleep(80)
      client.abort()
      await pending
      const record = await harness.read()
      expect(record.outcome).toBe('cancelled')
      expect(record.errorClass).toBeNull()
    } finally {
      await harness.cleanup()
    }
  })

  it('13. responses response.failed clean EOF => streamError', async () => {
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(
          'data: {"type":"response.failed","response":{"status":"failed","error":{"code":"server_error"}}}\n\n',
          { status: 200, headers: SSE },
        ),
    })
    try {
      await readAll(harness.url)
      const record = await harness.read()
      expect(record.outcome).toBe('streamError')
      expect(record.errorClass).toBe('server_error')
    } finally {
      await harness.cleanup()
    }
  })

  it('14. responses response.failed then client aborts => streamError', async () => {
    const gate = gated({
      initial:
        'data: {"type":"response.failed","response":{"error":{"type":"invalid_request"}}}\n\n',
    })
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () => gate.response,
    })
    try {
      await abortAfter(harness.url, (text) => text.includes('response.failed'))
      const record = await harness.read()
      expect(record.outcome).toBe('streamError')
      expect(record.errorClass).toBe('invalid_request')
      expect(record.outcome).not.toBe('completed')
    } finally {
      gate.close()
      await harness.cleanup()
    }
  })

  it('15. responses response.incomplete clean EOF => streamError', async () => {
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(
          'data: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}}}\n\n',
          { status: 200, headers: SSE },
        ),
    })
    try {
      await readAll(harness.url)
      const record = await harness.read()
      expect(record.outcome).toBe('streamError')
      expect(record.errorClass).toBe('max_output_tokens')
      expect(record.outcome).not.toBe('completed')
    } finally {
      await harness.cleanup()
    }
  })

  // ─── 二进制透传合同（Boss 修正）────────────────────────────────
  const completedSse = (marker: string) =>
    [
      `event: response.created\ndata: {"type":"response.created","response":{"id":"r1","model":"gpt-5.6-terra"}}\n\n`,
      `event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"${marker}"}\n\n`,
      `event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1","model":"gpt-5.6-terra","usage":{"input_tokens":7,"output_tokens":3}}}\n\n`,
    ].join('')

  /** 原始读取：decompress:false，拿到未被 Bun 解压/解码的字节，用于断言二进制透传。 */
  async function readRaw(url: string, acceptEncoding: string | null) {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (acceptEncoding !== null) headers['accept-encoding'] = acceptEncoding
    const response = await fetch(url, { method: 'POST', body: '{}', headers, decompress: false })
    return {
      status: response.status,
      contentEncoding: response.headers.get('content-encoding'),
      contentLength: response.headers.get('content-length'),
      bytes: Buffer.from(await response.arrayBuffer()),
    }
  }

  it('16. br 压缩：字节与响应头逐一透传，观测经 tee 取到语义', async () => {
    const compressed = brotliCompressSync(Buffer.from(completedSse('hello')))
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(compressed, {
          status: 200,
          headers: {
            ...SSE,
            'content-encoding': 'br',
            'content-length': String(compressed.length),
          },
        }),
    })
    try {
      const raw = await readRaw(harness.url, 'br')
      expect(raw.status).toBe(200)
      expect(raw.contentEncoding).toBe('br')
      expect(raw.contentLength).toBe(String(compressed.length))
      expect(Buffer.compare(raw.bytes, compressed)).toBe(0)
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.responseModel).toBe('gpt-5.6-terra')
      expect(record.firstModelEventMs).not.toBeNull()
      expect(record.outputTokens).toBe(3)
      expect(record.responseCompression).toBe('br')
      expect(harness.observeFailures.count()).toBe(0)
    } finally {
      await harness.cleanup()
    }
  })

  it('17. gzip 压缩：同样逐一透传并正确观测', async () => {
    const compressed = gzipSync(Buffer.from(completedSse('hello')))
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(compressed, {
          status: 200,
          headers: {
            ...SSE,
            'content-encoding': 'gzip',
            'content-length': String(compressed.length),
          },
        }),
    })
    try {
      const raw = await readRaw(harness.url, 'gzip')
      expect(raw.contentEncoding).toBe('gzip')
      expect(Buffer.compare(raw.bytes, compressed)).toBe(0)
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.responseModel).toBe('gpt-5.6-terra')
      expect(record.outputTokens).toBe(3)
      expect(harness.observeFailures.count()).toBe(0)
    } finally {
      await harness.cleanup()
    }
  })

  it('18. accept-encoding 原样转发：客户端没发则上游收到空，发了 br 则收到 br', async () => {
    const seen: Array<string | null> = []
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: (request) => {
        seen.push(request.headers.get('accept-encoding'))
        return new Response(completedSse('x'), { status: 200, headers: SSE })
      },
    })
    try {
      await readRaw(harness.url, null)
      await readRaw(harness.url, 'br')
      expect(seen[0]).toBeNull()
      expect(seen[1]).toBe('br')
    } finally {
      await harness.cleanup()
    }
  })

  it('19. 未知编码：原样透传、不判 stream_closed、observeFailures +1', async () => {
    const body = 'x-unknown-bytes'
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(body, { status: 200, headers: { ...SSE, 'content-encoding': 'x-unknown' } }),
    })
    try {
      const raw = await readRaw(harness.url, null)
      expect(raw.contentEncoding).toBe('x-unknown')
      expect(raw.bytes.toString('utf8')).toBe(body)
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.errorClass).toBeNull()
      expect(harness.observeFailures.count()).toBe(1)
    } finally {
      await harness.cleanup()
    }
  })

  it('20. corrupt 压缩体：记 decompress_failed、不判 stream_closed、有界返回、observeFailures +1', async () => {
    const valid = brotliCompressSync(Buffer.from(completedSse('x')))
    const corrupt = Buffer.concat([
      valid.subarray(0, 8),
      Buffer.from([0x00, 0xff, 0x13, 0x37, 0x42]),
    ])
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(corrupt, { status: 200, headers: { ...SSE, 'content-encoding': 'br' } }),
    })
    try {
      const started = Date.now()
      await readRaw(harness.url, 'br')
      const record = await harness.read()
      expect(Date.now() - started).toBeLessThan(3_000)
      expect(record.outcome).toBe('streamError')
      expect(record.errorClass).toBe('decompress_failed')
      expect(record.errorClass).not.toBe('stream_closed')
      expect(harness.observeFailures.count()).toBe(1)
    } finally {
      await harness.cleanup()
    }
  })

  it('21. 解码客户端与原始客户端都能消费同一个压缩流', async () => {
    const compressed = brotliCompressSync(Buffer.from(completedSse('both')))
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(compressed, { status: 200, headers: { ...SSE, 'content-encoding': 'br' } }),
    })
    try {
      const decoded = await fetch(harness.url, {
        method: 'POST',
        body: '{}',
        headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
      }).then((response) => response.text())
      expect(decoded).toContain('response.completed')
      const raw = await readRaw(harness.url, 'br')
      expect(Buffer.compare(raw.bytes, compressed)).toBe(0)
    } finally {
      await harness.cleanup()
    }
  })

  it('22. 非流式 JSON + gzip：字节逐一透传，JSON 模式观测正确', async () => {
    const json = JSON.stringify({
      id: 'resp_1',
      object: 'response',
      status: 'completed',
      model: 'gpt-5.6-terra',
      output: [],
      usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 },
    })
    const compressed = gzipSync(Buffer.from(json))
    const harness = await setup({
      modelApi: 'openai.responses',
      path: '/responses',
      upstreamFetch: () =>
        new Response(compressed, {
          status: 200,
          headers: {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': String(compressed.length),
          },
        }),
    })
    try {
      const raw = await readRaw(harness.url, 'gzip')
      expect(raw.contentEncoding).toBe('gzip')
      expect(raw.contentLength).toBe(String(compressed.length))
      expect(Buffer.compare(raw.bytes, compressed)).toBe(0)
      const record = await harness.read()
      expect(record.outcome).toBe('completed')
      expect(record.responseModel).toBe('gpt-5.6-terra')
      expect(record.inputTokens).toBe(7)
      expect(record.outputTokens).toBe(3)
      expect(record.isStream).toBeNull()
      expect(record.responseCompression).toBe('gzip')
      expect(harness.observeFailures.count()).toBe(0)
    } finally {
      await harness.cleanup()
    }
  })
})
