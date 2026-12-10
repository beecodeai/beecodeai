import { afterEach, describe, expect, it, vi } from 'vitest'
import { handleDaemonResource } from '../../src/handlers/daemon-resource'
import { setResourceMonitor } from '../../src/resources/resource-monitor-singleton'
import type { SessionResourceSnapshot } from '../../src/resources/resource-monitor-types'
import type { HandlerCtx } from '../../src/rpc'
import { SessionRegistry } from '../../src/session/registry'

function snapshot(sessionId: number): SessionResourceSnapshot {
  return {
    sessionId,
    cpuCores: 0,
    cpuQuotaCores: 0,
    cpuThrottleRatio: 0,
    memoryCurrentBytes: 0,
    memoryAnonBytes: 0,
    memoryPeakBytes: 0,
    memoryOomKills: 0,
    ioReadBps: 0,
    ioWriteBps: 0,
    pidsCurrent: 1,
    pidsMax: 100,
    breaker: { state: 'normal' },
  }
}

/** 只实现 handler 用到的两个只读方法的假 monitor */
function monitor(sessionIds: number[]) {
  return {
    getPsiHealth: () => ({ memory: 'ok', io: 'ok', path: '/fake/sessions' }),
    freezeSnapshot: async () => ({ sessions: sessionIds.map(snapshot) }),
  }
}

function ctx(registry: SessionRegistry): HandlerCtx {
  return { registry, requestId: 'resource-identity' } as HandlerCtx
}

afterEach(() => {
  setResourceMonitor(null)
  vi.restoreAllMocks()
})

describe('daemon/runtime/resource session identity', () => {
  it('returns a preparing placeholder session with its real task/agent identity', async () => {
    // 回归（task 44326）：占位会话在 worker 启动期间就有 cgroup scope，
    // 资源快照会读到它；身份必须此时已写入，否则整份响应校验失败 → 500。
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder(123456, {
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
    })
    setResourceMonitor(monitor([123456]) as never)

    const result = await handleDaemonResource(ctx(registry), {})

    expect(result.sessions).toHaveLength(1)
    expect(result.sessions[0]).toMatchObject({
      sessionId: 123456,
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'claude',
      activity: { status: 'preparing' },
    })
    expect(result.activeSessionCount).toBe(1)
  })

  it('skips a scope whose registry entry is already gone and keeps the count on emitted rows', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    setResourceMonitor(monitor([777777]) as never)

    const result = await handleDaemonResource(ctx(registry), {})

    expect(result.sessions).toEqual([])
    expect(result.activeSessionCount).toBe(0)
    expect(warn.mock.calls.flat().join('\n')).toContain('777777')
  })
})
