import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import { apiCors, CLIENT_SHELL_ORIGINS, resolveCorsOrigins } from '../../src/cors-origin.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import type { Router } from '../../src/router.js'

const TAURI_ORIGIN = 'tauri://localhost'

function probeApp(env: NodeJS.ProcessEnv = {}): Hono {
  const app = new Hono()
  app.use('/api/*', apiCors(env))
  app.get('/api/probe', (c) => c.json({ ok: true }))
  app.post('/api/probe', (c) => c.json({ ok: true }))
  return app
}

describe('apiCors 白名单模式', () => {
  it('命中客户端壳 Origin：预检回该 Origin，并带 Vary: Origin', async () => {
    const res = await probeApp().request('/api/probe', {
      method: 'OPTIONS',
      headers: {
        origin: TAURI_ORIGIN,
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization,content-type',
      },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe(TAURI_ORIGIN)
    expect(res.headers.get('vary')).toContain('Origin')
    expect(res.headers.get('access-control-allow-headers')).toContain('Authorization')
  })

  it('命中客户端壳 Origin：实际请求回该 Origin', async () => {
    const res = await probeApp().request('/api/probe', {
      method: 'POST',
      headers: { origin: 'http://localhost', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost')
    expect(res.headers.get('vary')).toBe('Origin')
  })

  it('命中环境变量里额外配置的 Origin', async () => {
    const app = probeApp({ BEECODEAI_SERVER_CORS_ORIGINS: 'https://center.example.test:8443/' })
    const res = await app.request('/api/probe', {
      method: 'POST',
      headers: { origin: 'https://center.example.test:8443', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.headers.get('access-control-allow-origin')).toBe('https://center.example.test:8443')
  })

  it('未命中：不回 Allow-Origin，响应本身照常返回', async () => {
    const res = await probeApp().request('/api/probe', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('未命中：预检仍回 204，但不带 Allow-Origin', async () => {
    const res = await probeApp().request('/api/probe', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('无 Origin（CLI / daemon / curl）：不回 Allow-Origin，响应 200', async () => {
    const res = await probeApp().request('/api/probe', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })

  it('Origin: null 按未命中处理', async () => {
    const res = await probeApp().request('/api/probe', {
      method: 'POST',
      headers: { origin: 'null', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.headers.get('access-control-allow-origin')).toBeNull()
  })
})

describe('apiCors 显式通配模式', () => {
  it('配置 * 时回 Allow-Origin: *，且不追加 Vary: Origin（Hono 原生通配行为）', async () => {
    const app = probeApp({ BEECODEAI_SERVER_CORS_ORIGINS: '*' })
    const res = await app.request('/api/probe', {
      method: 'OPTIONS',
      headers: { origin: 'https://any.example', 'access-control-request-method': 'POST' },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    // Hono 原生通配模式只对预检追加 Access-Control-Request-Headers，不追加 Vary: Origin。
    expect(res.headers.get('vary') ?? '').not.toContain('Origin')
  })

  it('* 与具体 Origin 混配时由通配覆盖，不退化成静默失效', async () => {
    const app = probeApp({
      BEECODEAI_SERVER_CORS_ORIGINS: 'https://center.example.test, *',
    })
    const res = await app.request('/api/probe', {
      method: 'POST',
      headers: { origin: 'https://any.example', 'content-type': 'application/json' },
      body: '{}',
    })
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
  })
})

describe('resolveCorsOrigins', () => {
  it('未配置时只有客户端壳 Origin', () => {
    expect(resolveCorsOrigins({})).toEqual([...CLIENT_SHELL_ORIGINS])
  })

  it('额外来源做规范化、去重后并入', () => {
    expect(
      resolveCorsOrigins({
        BEECODEAI_SERVER_CORS_ORIGINS: ' https://a.example.test:8443/ , http://localhost , ',
      }),
    ).toEqual([...CLIENT_SHELL_ORIGINS, 'https://a.example.test:8443'])
  })

  it('* 优先于具体来源', () => {
    expect(resolveCorsOrigins({ BEECODEAI_SERVER_CORS_ORIGINS: 'https://a.example.test,*' })).toBe(
      '*',
    )
  })

  it('非法值在启动阶段失败', () => {
    for (const value of [
      'https://a.example.test/path',
      'ftp://a.example.test',
      'null',
      'http://u:p@a.example.test',
      'tauri://localhost',
    ]) {
      expect(() => resolveCorsOrigins({ BEECODEAI_SERVER_CORS_ORIGINS: value })).toThrow(
        'BEECODEAI_SERVER_CORS_ORIGINS',
      )
    }
  })
})

describe('buildApp 接入', () => {
  it('预检走的是 app-builder 挂载的这套策略', async () => {
    const app = buildApp({
      deps: {} as ServerDependencies,
      router: { audience: () => undefined } as unknown as Router,
    })
    const res = await app.request('/api/anything', {
      method: 'OPTIONS',
      headers: { origin: 'http://localhost', 'access-control-request-method': 'POST' },
    })
    expect(res.status).toBe(204)
    expect(res.headers.get('access-control-allow-origin')).toBe('http://localhost')
  })
})
