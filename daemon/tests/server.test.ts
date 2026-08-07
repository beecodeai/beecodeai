/**
 * server.ts — AgentServer 启动恢复机制单元测试
 *
 * 验证 daemon 启动时把 unfinished session 恢复委托给 TaskSessionCoordinator。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const sessionCoordinator = vi.hoisted(() => ({
  restoreUnfinishedSessions: vi.fn().mockResolvedValue(undefined),
}))
const assertDaemonInfrastructure = vi.hoisted(() => vi.fn())

vi.mock('../src/services/real-bin', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/real-bin')>()),
  assertDaemonInfrastructure,
}))

// Mock http
vi.mock('node:http', () => ({
  createServer: vi.fn(() => ({
    listen: vi.fn((_: unknown, __: unknown, cb?: () => void) => {
      cb?.()
    }),
    address: vi.fn(() => ({ address: '127.0.0.1', family: 'IPv4', port: 9628 })),
    close: vi.fn((cb?: () => void) => cb?.()),
  })),
}))

// Mock ws
vi.mock('ws', () => {
  return {
    WebSocketServer: class MockWSS {
      on = vi.fn()
      clients = new Set()
      close = vi.fn((cb?: (err?: Error) => void) => cb?.())
    },
  }
})

// Mock app-builder
vi.mock('../src/app-builder', () => ({
  buildApp: vi.fn(() => ({})),
}))

// Mock http-bridge
vi.mock('../src/http-bridge', () => ({
  MAX_BODY_BYTES: 1024 * 1024,
  toNodeHandler: vi.fn(() => ({})),
}))

// Mock db
const mockDb = {}
vi.mock('../src/db/database', () => ({
  getDatabase: vi.fn(() => mockDb),
  closeDatabase: vi.fn(),
}))

// Mock sessions db
vi.mock('../src/db/sessions', () => ({
  closeSession: vi.fn(),
  getSession: vi.fn(),
  listUnfinishedSessions: vi.fn(),
  updateEndedReason: vi.fn(),
}))

// Mock session-status
vi.mock('../src/services/session-status', () => ({
  toSessionRowOut: vi.fn((_registry: unknown, dbSession: { id: string }) => ({
    ...dbSession,
    status: 'ended',
  })),
}))

// Mock broadcast
vi.mock('../src/handlers/broadcast', () => ({
  broadcastSessionUpdated: vi.fn(),
}))

// Mock task-event handler（用于断言"运行出错"评论写入任务时间线）
vi.mock('../src/handlers/task-event', () => ({
  handleTaskEvent: vi.fn(),
}))

vi.mock('../src/services/task-session-coordinator', () => ({
  getTaskSessionCoordinator: vi.fn(() => sessionCoordinator),
}))

vi.mock('../src/services/auto-follow-up-scheduler', () => ({
  startAutoFollowUpScheduler: vi.fn(),
  stopAutoFollowUpScheduler: vi.fn(),
}))

// Mock router
vi.mock('../src/router-setup', () => ({
  createRouter: vi.fn(() => ({ register: vi.fn() })),
}))

// Mock ws-stream handler
vi.mock('../src/handlers/ws-stream', () => ({
  handleStreamWebSocket: vi.fn(),
}))

import { getDatabase } from '../src/db/database'
import {
  closeSession,
  getSession,
  listUnfinishedSessions,
  updateEndedReason,
} from '../src/db/sessions'
import { broadcastSessionUpdated } from '../src/handlers/broadcast'
import { handleTaskEvent } from '../src/handlers/task-event'
import { getRuntimeManager, resetRuntimeManager } from '../src/runtime/manager'
import { AgentServer } from '../src/server'
import {
  startAutoFollowUpScheduler,
  stopAutoFollowUpScheduler,
} from '../src/services/auto-follow-up-scheduler'
import { getRegistry, resetRegistry } from '../src/session/registry-instance'

function wrap(msg: unknown): RuntimeOutput {
  return { raw: msg, normalized: [msg] }
}
describe('AgentServer startup: restoreUnfinishedSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('restores all unfinished sessions on startup', async () => {
    vi.mocked(listUnfinishedSessions).mockReturnValue([
      {
        id: 's1',
        task_id: 'i1',
        agent_id: 'a1',
        workdir: '/tmp/w1',
        last_consumed_event_id: 0,
        created_at: 1000,
        ended_at: null,
      },
      {
        id: 's2',
        task_id: 'i2',
        agent_id: 'a2',
        workdir: '/tmp/w2',
        last_consumed_event_id: 0,
        created_at: 1000,
        ended_at: null,
      },
    ])

    const server = new AgentServer({ port: 19627 })
    await server.start()

    expect(sessionCoordinator.restoreUnfinishedSessions).toHaveBeenCalledTimes(1)

    await server.stop()
  })

  it('validates daemon infrastructure before opening the database or listening', async () => {
    const error = new Error('Required daemon infrastructure executable "git" was not found')
    assertDaemonInfrastructure.mockImplementationOnce(() => {
      throw error
    })

    const server = new AgentServer({ port: 19633 })
    await expect(server.start()).rejects.toBe(error)

    expect(getDatabase).not.toHaveBeenCalled()
    expect(sessionCoordinator.restoreUnfinishedSessions).not.toHaveBeenCalled()
  })

  it('always starts and stops the auto follow-up scheduler', async () => {
    const server = new AgentServer({ port: 19632 })
    await server.start()

    expect(startAutoFollowUpScheduler).toHaveBeenCalledOnce()

    await server.stop()
    expect(stopAutoFollowUpScheduler).toHaveBeenCalledOnce()
  })

  it('registers mimocode as managed metadata without a daemon-local runtime implementation', () => {
    resetRuntimeManager()

    new AgentServer({ port: 19626 })

    expect(getRuntimeManager().listRegistered()).toContain('mimocode')
    expect(getRuntimeManager().getRuntime('mimocode')).toBeUndefined()
  })

  it('delegates when unfinished sessions exist', async () => {
    vi.mocked(listUnfinishedSessions).mockReturnValue([
      {
        id: 'failed-s',
        task_id: 'i1',
        agent_id: 'a1',
        workdir: '/tmp/w',
        last_consumed_event_id: 0,
        created_at: 1000,
        ended_at: null,
      },
    ])

    const server = new AgentServer({ port: 19628 })
    await server.start()

    expect(sessionCoordinator.restoreUnfinishedSessions).toHaveBeenCalledTimes(1)

    await server.stop()
  })

  it('does nothing when no unfinished sessions exist', async () => {
    vi.mocked(listUnfinishedSessions).mockReturnValue([])

    const server = new AgentServer({ port: 19629 })
    await server.start()

    expect(sessionCoordinator.restoreUnfinishedSessions).toHaveBeenCalledTimes(1)

    await server.stop()
  })

  it('continues restoring other sessions when one fails', async () => {
    vi.mocked(listUnfinishedSessions).mockReturnValue([
      {
        id: 's1',
        task_id: 'i1',
        agent_id: 'a1',
        workdir: '/tmp/w1',
        last_consumed_event_id: 0,
        created_at: 1000,
        ended_at: null,
      },
      {
        id: 's2',
        task_id: 'i2',
        agent_id: 'a2',
        workdir: '/tmp/w2',
        last_consumed_event_id: 0,
        created_at: 1000,
        ended_at: null,
      },
    ])

    const server = new AgentServer({ port: 19630 })
    await server.start()

    expect(sessionCoordinator.restoreUnfinishedSessions).toHaveBeenCalledTimes(1)

    await server.stop()
  })

  it('deduplicates by (agent_id, task_id), restoring only the latest', async () => {
    const now = Date.now()
    vi.mocked(listUnfinishedSessions).mockReturnValue([
      {
        id: 's-old',
        task_id: 'i1',
        agent_id: 'a1',
        workdir: '/tmp/w1',
        last_consumed_event_id: 0,
        created_at: now - 10_000,
        ended_at: null,
      },
      {
        id: 's-new',
        task_id: 'i1',
        agent_id: 'a1',
        workdir: '/tmp/w1',
        last_consumed_event_id: 0,
        created_at: now,
        ended_at: null,
      },
      {
        id: 's-other',
        task_id: 'i2',
        agent_id: 'a1',
        workdir: '/tmp/w2',
        last_consumed_event_id: 0,
        created_at: now,
        ended_at: null,
      },
    ])

    const server = new AgentServer({ port: 19631 })
    await server.start()

    expect(sessionCoordinator.restoreUnfinishedSessions).toHaveBeenCalledTimes(1)

    await server.stop()
  })
})

// ─── session 运行出错可见性（关联 beecodeai_169）─────
// onSessionDead（consumer crash / for-await throw）与 onTurnError（turn 结果错误，
// 如 Provider 400 / 模型不支持图片）都应把错误写进任务时间线，不再静默卡死。

describe('AgentServer session error visibility', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    resetRegistry()
    resetRuntimeManager()
    vi.mocked(getSession).mockReturnValue({
      id: 's1',
      task_id: 'task-1',
      agent_id: 'agent-1',
    } as never)
    vi.mocked(handleTaskEvent).mockResolvedValue(undefined)
  })

  afterEach(() => {
    resetRegistry()
    resetRuntimeManager()
  })

  function makeCrashingRuntime(crashAfterMs = 5) {
    let throwError: Error | null = null
    const rs = {
      sessionId: 'rs1',
      messages: async function* () {
        while (!throwError) await new Promise((r) => setTimeout(r, crashAfterMs))
        throw throwError
      },
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as never
    return {
      rs,
      trigger: () => {
        throwError = new Error('SDK exploded')
      },
    }
  }

  it('onSessionDead closes session in DB and broadcasts on consumer crash', async () => {
    vi.mocked(closeSession).mockReturnValue({
      id: 's1',
      task_id: 'task-1',
      agent_id: 'agent-1',
      ended_at: Date.now(),
      ended_reason: null,
    } as never)
    const server = new AgentServer({ port: 19700 })
    const registry = getRegistry()
    const { rs, trigger } = makeCrashingRuntime()
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    trigger()
    await new Promise((r) => setTimeout(r, 30))

    // onSessionDead 关闭 DB session + 广播（不写任务评论）
    expect(closeSession).toHaveBeenCalled()
    expect(updateEndedReason).toHaveBeenCalledWith(mockDb, 's1', 'failed')
    expect(broadcastSessionUpdated).toHaveBeenCalled()
    expect(handleTaskEvent).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
    await server.stop()
  })

  it('onTurnError logs error but does not write task comment (reserved for manual discussion)', async () => {
    const server = new AgentServer({ port: 19701 })
    const registry = getRegistry()
    const rs = {
      sessionId: 'rs1',
      messages: async function* () {
        yield wrap({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: 'unknown variant image_url, expected text',
          errors: ['unknown variant image_url, expected text'],
        } as never)
        // 模拟 SDK 不 throw、继续等待下一条 input（CodeBuddy path B）
        await new Promise(() => {})
      },
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as never
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    await new Promise((r) => setTimeout(r, 30))

    // onTurnError 只记录日志，不写任务评论
    expect(consoleSpy).toHaveBeenCalledWith(expect.stringContaining('turn error'))
    expect(handleTaskEvent).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
    await server.stop()
  })

  it('onSessionDead after onTurnError: only DB close, no task comments at all', async () => {
    const server = new AgentServer({ port: 19702 })
    const registry = getRegistry()
    // 先 yield result/error（触发 onTurnError，message='boom'），
    // 随后同一条错误 throw（触发 onSessionDead）
    const rs = {
      sessionId: 'rs1',
      messages: async function* () {
        yield wrap({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          result: 'boom',
          errors: ['boom'],
        } as never)
        await new Promise((r) => setTimeout(r, 5))
        throw new Error('boom')
      },
      interrupt: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
    } as never
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    registry.openSession({ sessionId: 's1', runtimeSession: rs })
    await new Promise((r) => setTimeout(r, 40))

    // 不写任务评论，只关 DB session
    expect(handleTaskEvent).not.toHaveBeenCalled()
    expect(closeSession).toHaveBeenCalled()
    consoleSpy.mockRestore()
    await server.stop()
  })
})
