import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ObservationGateway, resolveProxy } from '../../../src/observation/gateway'
import { isObservationEnabled } from '../../../src/observation/service'
import { ObservationStore } from '../../../src/observation/store'

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'observation-proxy-'))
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

describe('ObservationGateway proxy contract', () => {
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
    const store = new ObservationStore({ dbPath: join(dir, 'proxy.db') })
    const gateway = new ObservationGateway({ store, now: () => Date.now() })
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
    const store = new ObservationStore({ dbPath: join(dir, 'nofallback.db') })
    const gateway = new ObservationGateway({ store, now: () => Date.now() })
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

describe('observation kill switch', () => {
  it('defaults on and only disables for explicit off values', () => {
    expect(isObservationEnabled({})).toBe(true)
    expect(isObservationEnabled({ BEECODEAI_OBSERVATION_ENABLED: '' })).toBe(true)
    expect(isObservationEnabled({ BEECODEAI_OBSERVATION_ENABLED: '1' })).toBe(true)
    expect(isObservationEnabled({ BEECODEAI_OBSERVATION_ENABLED: 'true' })).toBe(true)
    for (const value of ['0', 'false', 'off', 'no', 'FALSE', ' Off ']) {
      expect(isObservationEnabled({ BEECODEAI_OBSERVATION_ENABLED: value })).toBe(false)
    }
  })
})

describe('ObservationGateway privacy canary', () => {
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
    const store = new ObservationStore({ dbPath: join(dir, 'privacy.db') })
    const gateway = new ObservationGateway({ store, now: () => Date.now() })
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
      const secret = 'sk-TEST_ONLY_FAKE_CREDENTIAL_123'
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
