import { describe, expect, it, vi } from 'vitest'
import { createHeavyHandlers } from '../../src/handlers/heavy'
import type { HandlerCtx } from '../../src/rpc'
import type { SessionRegistry } from '../../src/session/registry'

const ctx: HandlerCtx = { registry: {} as SessionRegistry, requestId: 'request-heavy' }

describe('Daemon heavy handlers', () => {
  it('validates and starts a workload through the Daemon owner', async () => {
    const start = vi.fn(async () => ({ name: 'build', pid: 1234, status: 'started' as const }))
    const handlers = createHeavyHandlers({ start, list: vi.fn(), stop: vi.fn() })

    await expect(
      handlers.start(ctx, {
        name: 'build',
        argv: ['node', '', '-e', 'console.log(1)'],
        cwd: '/workspace',
        env: { PATH: '/custom/bin:/usr/bin', EMPTY: '' },
      }),
    ).resolves.toEqual({ name: 'build', pid: 1234, status: 'started' })
    expect(start).toHaveBeenCalledWith(
      'build',
      ['node', '', '-e', 'console.log(1)'],
      '/workspace',
      { PATH: '/custom/bin:/usr/bin', EMPTY: '' },
    )
  })

  it.each([
    [{ name: '../escape', argv: ['true'], cwd: '/workspace', env: {} }],
    [{ name: 'build', argv: [], cwd: '/workspace', env: {} }],
    [{ name: 'build', argv: [''], cwd: '/workspace', env: {} }],
    [{ name: 'build', argv: ['true'], env: {} }],
    [{ name: 'build', argv: ['true'], cwd: 'relative', env: {} }],
    [{ name: 'build', argv: ['true'], cwd: '/workspace\0bad', env: {} }],
    [{ name: 'build', argv: ['true'], cwd: '/workspace', env: { 'BAD=KEY': 'value' } }],
    [{ name: 'build', argv: ['true'], cwd: '/workspace', env: { BAD: 'value\0bad' } }],
    [{ name: 'build', argv: ['true'], cwd: '/workspace', env: {}, unexpected: true }],
  ])('rejects invalid start body %# before touching cgroup state', async (body) => {
    const start = vi.fn()
    const handlers = createHeavyHandlers({ start, list: vi.fn(), stop: vi.fn() })

    await expect(handlers.start(ctx, body)).rejects.toMatchObject({ code: 'InvalidParams' })
    expect(start).not.toHaveBeenCalled()
  })

  it('lists and stops workloads through the same owner', async () => {
    const workload = {
      name: 'build',
      alive: true,
      pidsCurrent: 1,
      pidsMax: 10,
      cpu: { cores: 0.5, throttleRatio: 0 },
      memory: { currentBytes: 42, peakBytes: 64, maxBytes: 1_000, oomKilled: false },
      io: { readBps: 1, writeBps: 2 },
    }
    const list = vi.fn(async () => [workload])
    const stop = vi.fn(async () => undefined)
    const handlers = createHeavyHandlers({ start: vi.fn(), list, stop })

    await expect(handlers.list(ctx, {})).resolves.toEqual({
      items: [workload],
    })
    await expect(handlers.stop(ctx, { name: 'build' })).resolves.toEqual({
      name: 'build',
      stopped: true,
    })
  })
})
