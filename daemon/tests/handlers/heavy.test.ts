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
      handlers.start(ctx, { name: 'build', argv: ['node', '-e', 'console.log(1)'] }),
    ).resolves.toEqual({ name: 'build', pid: 1234, status: 'started' })
    expect(start).toHaveBeenCalledWith('build', ['node', '-e', 'console.log(1)'])
  })

  it.each([
    [{ name: '../escape', argv: ['true'] }],
    [{ name: 'build', argv: [] }],
    [{ name: 'build', argv: ['true'], unexpected: true }],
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
      pids_current: 1,
      pids_max: 10,
      cpu: { cores: 0.5, throttle_ratio: 0 },
      memory: { current_bytes: 42, peak_bytes: 64, max_bytes: 1_000, oom_killed: false },
      io: { read_bps: 1, write_bps: 2 },
    }
    const list = vi.fn(async () => [workload])
    const stop = vi.fn(async () => undefined)
    const handlers = createHeavyHandlers({ start: vi.fn(), list, stop })

    await expect(handlers.list(ctx, {})).resolves.toEqual({
      workloads: [workload],
    })
    await expect(handlers.stop(ctx, { name: 'build' })).resolves.toEqual({
      name: 'build',
      stopped: true,
    })
  })
})
