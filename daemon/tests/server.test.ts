/**
 * server.ts — AgentServer 启动恢复机制单元测试
 *
 * 验证 daemon 启动时 restoreUnfinishedSessions 行为：
 *  - 扫描 DB 中 ended_at IS NULL 的 session
 *  - 按 (agent_id, task_id) 分组，每组只恢复最新的 session
 *  - 对每个调用 ensureSessionOpen 重新拉起
 *  - ensureSessionOpen 内部失败时会调用 markSessionFailed（设置 ended_at + 清理 entry）
 *  - server 层 catch 只记录日志，markSessionFailed 已在 ensureSessionOpen 内执行
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Mock http
vi.mock('node:http', () => ({
  createServer: vi.fn(() => ({
    listen: vi.fn((_: unknown, __: unknown, cb?: () => void) => {
      cb?.()
    }),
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

// Mock session-service
vi.mock('../src/services/session-lifecycle', () => ({
  ensureSessionOpen: vi.fn().mockResolvedValue(undefined),
}))

// Mock router
vi.mock('../src/router-setup', () => ({
  createRouter: vi.fn(() => ({ register: vi.fn() })),
}))

// Mock ws-stream handler
vi.mock('../src/handlers/ws-stream', () => ({
  handleStreamWebSocket: vi.fn(),
}))

import { closeSession, listUnfinishedSessions } from '../src/db/sessions'
import { broadcastSessionUpdated } from '../src/handlers/broadcast'
import { AgentServer } from '../src/server'
import { ensureSessionOpen } from '../src/services/session-lifecycle'

describe('AgentServer startup: restoreUnfinishedSessions', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(ensureSessionOpen).mockResolvedValue(undefined)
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

    // 两个 session 都尝试 restore
    expect(ensureSessionOpen).toHaveBeenCalledTimes(2)
    const restoredIds = vi.mocked(ensureSessionOpen).mock.calls.map((c) => c[1])
    expect(restoredIds).toContain('s1')
    expect(restoredIds).toContain('s2')

    await server.stop()
  })

  it('server catch block only logs — markSessionFailed 在 ensureSessionOpen 内部已执行', async () => {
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
    vi.mocked(ensureSessionOpen).mockRejectedValueOnce(new Error('spawn failed'))

    const server = new AgentServer({ port: 19628 })
    await server.start()

    // server 层不重复调用 closeSession（真实 markSessionFailed 行为
    // 由 session-lifecycle.test.ts + ensure-session-open-zombie.test.ts 覆盖）
    expect(closeSession).not.toHaveBeenCalled()
    expect(broadcastSessionUpdated).not.toHaveBeenCalled()

    await server.stop()
  })

  it('does nothing when no unfinished sessions exist', async () => {
    vi.mocked(listUnfinishedSessions).mockReturnValue([])

    const server = new AgentServer({ port: 19629 })
    await server.start()

    expect(ensureSessionOpen).not.toHaveBeenCalled()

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
    // s1 失败，s2 成功
    vi.mocked(ensureSessionOpen).mockRejectedValueOnce(new Error('s1 failed'))

    const server = new AgentServer({ port: 19630 })
    await server.start()

    // 两个都被尝试
    expect(ensureSessionOpen).toHaveBeenCalledTimes(2)
    // server 层不重复调用 closeSession（markSessionFailed 在 ensureSessionOpen 内已执行）
    expect(closeSession).not.toHaveBeenCalled()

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

    // 只恢复每组最新 session：s-new (a1:t1) 和 s-other (a1:t2)
    expect(ensureSessionOpen).toHaveBeenCalledTimes(2)
    const restoredIds = vi.mocked(ensureSessionOpen).mock.calls.map((c) => c[1])
    expect(restoredIds).toContain('s-new')
    expect(restoredIds).toContain('s-other')
    expect(restoredIds).not.toContain('s-old')

    await server.stop()
  })
})
