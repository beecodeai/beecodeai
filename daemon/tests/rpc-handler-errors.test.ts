import { Hono } from 'hono'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { parseInbound } from '../src/api-helpers'
import { Router } from '../src/router'
import { dispatchRpc } from '../src/rpc-http-handler'

function appWith(router: Router) {
  const app = new Hono()
  app.post('/api/:module/:action', (c) => dispatchRpc(c, {} as never, router, () => undefined))
  return app
}

describe('daemon RPC handler error classification', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    vi.spyOn(console, 'error').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('maps outbound schema violations to InvalidDaemonResponse 502 with the actionable message', async () => {
    const router = new Router()
    router.register('test/boom', async () => {
      z.object({ taskId: z.number().int().positive() }).parse({ taskId: 0 })
    })

    const response = await appWith(router).request('/api/test/boom', {
      method: 'POST',
      body: '{}',
    })

    expect(response.status).toBe(502)
    expect(await response.json()).toEqual({
      code: 'InvalidDaemonResponse',
      message: '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员',
    })
    // 转成 RpcError 前已把 issues（含字段路径）写进日志，管理员仍可定位。
    const logged = vi
      .mocked(console.error)
      .mock.calls.flat()
      .map(String)
      .join('\n')
    expect(logged).toContain('taskId')
    expect(logged).toContain('too_small')
  })

  it('keeps inbound parse failures as InvalidParams 400', async () => {
    const router = new Router()
    router.register('test/input', async (_ctx, raw) => {
      parseInbound('test/input', z.object({ n: z.number() }), raw)
      return { ok: true }
    })

    const response = await appWith(router).request('/api/test/input', {
      method: 'POST',
      body: '{}',
    })

    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ code: 'InvalidParams' })
  })

  it('keeps genuinely unexpected errors as InternalError 500', async () => {
    const router = new Router()
    router.register('test/crash', async () => {
      throw new Error('boom')
    })

    const response = await appWith(router).request('/api/test/crash', {
      method: 'POST',
      body: '{}',
    })

    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ code: 'InternalError', message: 'Internal error' })
  })
})
