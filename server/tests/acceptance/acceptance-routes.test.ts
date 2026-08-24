import { expect, it, vi } from 'vitest'
import { registerAcceptanceRoutes } from '../../src/acceptance-routes.js'
import type { RpcHandler } from '../../src/rpc.js'

function routes() {
  const handlers = new Map<string, RpcHandler>()
  registerAcceptanceRoutes((method, handler) => handlers.set(method, handler))
  return handlers
}

it('registers the five Runtime acceptance API methods and forwards validated inputs', async () => {
  const handlers = routes()
  expect([...handlers.keys()].sort()).toEqual([
    'acceptance/cancel',
    'acceptance/getReport',
    'acceptance/listRuns',
    'acceptance/start',
    'acceptance/status',
  ])
  const acceptance = {
    start: vi.fn(async () => ({ id: 1 })),
    status: vi.fn(async () => ({ run: { id: 1 }, cases: [] })),
    cancel: vi.fn(async () => ({ id: 1, status: 'cancelling' })),
    getReport: vi.fn(async () => ({ run: { id: 1 }, cases: [], markdown: '# report' })),
    listRuns: vi.fn(async () => ({ items: [] })),
  }
  const ctx = { deps: { acceptance }, requestId: 'request-1' } as never
  const target = {
    computerId: 2,
    runtimeType: 'claude',
    model: { kind: 'provider', providerId: 3 },
  }

  await handlers.get('acceptance/start')!(ctx, {
    profile: 'quick',
    rounds: 1,
    targets: [target],
  })
  await handlers.get('acceptance/status')!(ctx, { runId: 1 })
  await handlers.get('acceptance/cancel')!(ctx, { runId: 1 })
  await handlers.get('acceptance/getReport')!(ctx, { runId: 1 })
  await handlers.get('acceptance/listRuns')!(ctx, {
    limit: 10,
    before: { createdAt: 20, id: 4 },
  })

  expect(acceptance.start).toHaveBeenCalledWith(
    { profile: 'quick', rounds: 1, targets: [target] },
    'request-1',
  )
  expect(acceptance.status).toHaveBeenCalledWith(1)
  expect(acceptance.cancel).toHaveBeenCalledWith(1)
  expect(acceptance.getReport).toHaveBeenCalledWith(1)
  expect(acceptance.listRuns).toHaveBeenCalledWith(10, { createdAt: 20, id: 4 })
})

it('rejects extension fields instead of silently changing the API contract', async () => {
  const handler = routes().get('acceptance/status')!
  const ctx = { deps: { acceptance: { status: vi.fn() } }, requestId: 'request-2' } as never

  await expect(handler(ctx, { runId: 1, extension: true })).rejects.toMatchObject({
    code: 'InvalidParams',
  })
})
