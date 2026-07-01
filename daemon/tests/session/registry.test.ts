/**
 * registry.ts 单元测试 — SessionRegistry 核心行为（事件驱动重构后）
 *
 * 新设计：
 *  - openSession 接收 prompt 流（或用 initialEvents + consumeEvents 自动构建）
 *  - enqueue(sessionId, event) 替代 sendPrompt（推送 TaskEvent 到 TurnQueue）
 *  - sendPrompt 已删除
 *
 * 测试覆盖：
 *  - openSession 创建 entry（idle 状态 + buffer + turnQueue）
 *  - openSession 重复 sessionId 抛错
 *  - get 返回 entry
 *  - enqueue push 事件到 turnQueue（session 不存在时静默跳过）
 *  - close 写入 SessionTerminated{closed} + 清理

 *  - onSessionDead 在 SDK 死亡时回调
 *  - idle TTL
 */

// mock DB（consumeEvents 用 getLastConsumedEventId + updateConsumedEventId）
vi.mock('../../src/db/database.js', () => ({ getDatabase: vi.fn(() => ({ __mock: true })) }))
vi.mock('../../src/db/sessions.js', () => ({
  updateConsumedEventId: vi.fn(),
  getLastConsumedEventId: vi.fn(() => 0),
}))

import type { SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it, vi } from 'vitest'
import { SessionRegistry } from '../../src/session/registry'
import type { QueryFactory } from '../../src/session/sdk-adapter'

/** 创建一个可控的 prompt 流（push 消息 / close 终止） */
function makePromptStream(): AsyncIterable<SDKUserMessage> & { close: () => void } {
  let closed = false
  let resolveNext: (() => void) | null = null
  const stream: AsyncIterable<SDKUserMessage> = {
    [Symbol.asyncIterator]: async function* (): AsyncGenerator<SDKUserMessage> {
      while (true) {
        if (closed) return
        await new Promise<void>((r) => {
          resolveNext = r
        })
        if (closed) return
      }
    },
  }
  return Object.assign(stream, {
    close: () => {
      closed = true
      resolveNext?.()
      resolveNext = null
    },
  })
}

/** 创建一个 fake queryFactory（可控的 SDK 消息推送） */
function makeFakeQueryFactory(onMessage?: (msg: SDKMessage) => void): {
  factory: QueryFactory
  emit: (msg: SDKMessage) => void
  crash: (err: Error) => void
} {
  const messages: SDKMessage[] = []
  let crashError: Error | null = null
  let resolveNext: (() => void) | null = null

  return {
    factory: ((args: { prompt: AsyncIterable<SDKUserMessage> }) => {
      // 后台 drain prompt 流，让 consumeEvents generator 真正被驱动
      // （模拟真实 SDK 内部从 prompt 拉取 user message 的行为）
      void (async () => {
        try {
          for await (const _ of args.prompt) {
            /* drain */
          }
        } catch {
          /* ignore */
        }
      })()
      return {
        [Symbol.asyncIterator]: async function* (): AsyncGenerator<SDKMessage> {
          while (true) {
            if (crashError) throw crashError
            if (messages.length > 0) {
              const m = messages.shift()!
              onMessage?.(m)
              yield m
              continue
            }
            await new Promise<void>((r) => {
              resolveNext = r
            })
          }
        },
        interrupt: vi.fn(async () => {}),
      } as never
    }) as never as QueryFactory,
    emit: (msg: SDKMessage) => {
      messages.push(msg)
      resolveNext?.()
      resolveNext = null
    },
    crash: (err: Error) => {
      crashError = err
      resolveNext?.()
      resolveNext = null
    },
  }
}

describe('SessionRegistry (事件驱动重构后)', () => {
  it('openSession creates an entry with idle status', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
    })
    const entry = registry.get('s1')
    expect(entry).toBeDefined()
    expect(entry!.status).toBe('idle')
    expect(entry!.buffer).toBeDefined()
    expect(entry!.turnQueue).toBeDefined()
  })

  it('openSession throws if sessionId already exists', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
    })
    expect(() =>
      registry.openSession({
        sessionId: 's1',
        options: {} as never,
        prompt: makePromptStream(),
      }),
    ).toThrow(/already exists/)
  })

  it('activeCount counts live entries', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    expect(registry.activeCount).toBe(0)
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
    })
    expect(registry.activeCount).toBe(1)
  })

  it('enqueue pushes TaskEvent to turnQueue (session exists)', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
    })
    const event = {
      id: 1,
      task_id: 'i1',
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      created_at: Date.now(),
      content: 'hello',
    } as never
    registry.enqueue('s1', event)
    // 验证 turnQueue 有事件（通过 drainAll 检查）
    const entry = registry.get('s1')!
    const drained = await entry.turnQueue.drainAll()
    expect(drained).toHaveLength(1)
  })

  it('consumeEvents yield 前同步把 status 切到 turn-running（markTurnStart 修复回归测试）', async () => {
    // 回归 PR52 修复：consumeEvents 的 onTurnStart 回调接通 session.markTurnStart()
    // + entry.status = 'turn-running'。之前 markTurnStart 是死代码，status 永远 idle。
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const { factory } = makeFakeQueryFactory()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      agentId: 'a1',
      firstPromptContext: {
        agent: { id: 'a1', display_name: 'A1', description: '' },
        task: { id: 'i1', title: 'T' },
        repo: undefined,
      },
      initialEvents: [
        {
          id: 1,
          task_id: 'i1',
          type: 'agents_updated',
          author_id: 'boss',
          author_type: 'human',
          created_at: Date.now(),
          add: ['a1'],
          remove: [],
        } as never,
      ],
      queryFactory: factory,
    })
    const entry = registry.get('s1')!
    expect(entry.status).toBe('idle')

    // 触发 SDK 消费 prompt 流：consumeEvents drainAll 取出事件 → yield 前调 onTurnStart
    // 这里要等 SDK 消费一帧（fakeQuery 的 for-await 把 prompt 拉走）
    // onTurnStart 在 yield 前同步执行，所以下一帧 entry.status 应该是 'turn-running'
    await new Promise((r) => setTimeout(r, 20))
    expect(entry.status).toBe('turn-running')
    expect(entry.session.status).toBe('turn-running')
    expect(entry.lastTurnAt).toBeDefined()
  })

  it('onStatusChange 在 placeholder 路径的 onTurnStart 中被调用（idle → turn-running）', async () => {
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })
    const { factory } = makeFakeQueryFactory()

    // 模拟生产路径：先 registerPlaceholder（preparing），再 attachTurnQueue（含历史事件），再 openSession（idle）
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [
      {
        id: 1,
        task_id: 'i1',
        type: 'agents_updated',
        author_id: 'boss',
        author_type: 'human',
        created_at: Date.now(),
        add: ['a1'],
        remove: [],
      } as never,
    ])
    expect(registry.get('s1')!.status).toBe('preparing')

    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      agentId: 'a1',
      firstPromptContext: {
        agent: { id: 'a1', display_name: 'A1', description: '' },
        task: { id: 'i1', title: 'T' },
        repo: undefined,
      },
      queryFactory: factory,
    })

    // openSession 后 status 变为 idle，应广播一次
    expect(onStatusChange).toHaveBeenCalledWith('s1', 'idle')
    onStatusChange.mockClear()

    // 等 SDK 消费事件，触发 onTurnStart
    await new Promise((r) => setTimeout(r, 20))

    // 验证 idle → turn-running 时 onStatusChange 被调用
    expect(onStatusChange).toHaveBeenCalledWith('s1', 'turn-running')
    expect(registry.get('s1')!.status).toBe('turn-running')
  })

  it('onStatusChange 在新 session 路径的 onTurnStart 中被调用（idle → turn-running）', async () => {
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })
    const { factory } = makeFakeQueryFactory()

    // 直接 openSession（不经过 placeholder）
    // 注意：新 session 路径在 openSession 时不广播 idle 状态（无 onStatusChange 调用）
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      agentId: 'a1',
      firstPromptContext: {
        agent: { id: 'a1', display_name: 'A1', description: '' },
        task: { id: 'i1', title: 'T' },
        repo: undefined,
      },
      initialEvents: [
        {
          id: 1,
          task_id: 'i1',
          type: 'agents_updated',
          author_id: 'boss',
          author_type: 'human',
          created_at: Date.now(),
          add: ['a1'],
          remove: [],
        } as never,
      ],
      queryFactory: factory,
    })

    // 等 SDK 消费事件，触发 onTurnStart
    await new Promise((r) => setTimeout(r, 20))

    // 验证 idle → turn-running 时 onStatusChange 被调用
    expect(onStatusChange).toHaveBeenCalledWith('s1', 'turn-running')
    expect(registry.get('s1')!.status).toBe('turn-running')
  })

  it('onStatusChange 在新 session 路径创建 entry 时被调用（恢复场景：无 placeholder 直接 openSession）', () => {
    // 回归：daemon 重启后 restoreUnfinishedSessions → ensureSessionOpen → openSession
    // 此时 registry 为空（无 placeholder），走"新建 entry"分支。
    // entry 初始 status='idle'，应触发 onStatusChange 广播，让前端把 session
    // 从派生的 'failed'（registry 无 entry + DB ended_at IS NULL）更新为 'idle'。
    const onStatusChange = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onStatusChange })

    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
    })

    expect(registry.get('s1')!.status).toBe('idle')
    expect(onStatusChange).toHaveBeenCalledWith('s1', 'idle')
  })

  it('enqueue is a no-op for unknown session', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    // 不抛错
    registry.enqueue('unknown', { id: 1 } as never)
  })

  it('close appends SessionTerminated{closed} and removes entry', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    ps.close() // 先关 prompt 流让 consumer 可退出
    await registry.close('s1')
    expect(registry.get('s1')).toBeUndefined()
    expect(registry.activeCount).toBe(0)
  })

  it('close on unknown session is a no-op', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    await expect(registry.close('unknown')).resolves.toBeUndefined()
  })

  it('onSessionDead callback invoked when consumer crashes', async () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    const { factory, crash } = makeFakeQueryFactory()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
      queryFactory: factory,
    })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    crash(new Error('SDK exploded'))
    await new Promise((r) => setTimeout(r, 20))
    expect(onSessionDead).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ message: 'SDK exploded' }),
    )
    expect(registry.get('s1')).toBeUndefined()
    consoleSpy.mockRestore()
  })

  it('onSessionDead NOT invoked on explicit close', async () => {
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionDead })
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    ps.close()
    await registry.close('s1')
    expect(onSessionDead).not.toHaveBeenCalled()
  })

  it('onSessionClosed callback invoked on explicit close', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed })
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    ps.close()
    await registry.close('s1')
    expect(onSessionClosed).toHaveBeenCalledWith('s1')
  })

  it('onSessionClosed callback invoked on idle timeout', async () => {
    const onSessionClosed = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 50, onSessionClosed })
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    // idle 50ms + close 超时 500ms = 等待 700ms 确保 session 被清理
    await new Promise((r) => setTimeout(r, 700))
    expect(onSessionClosed).toHaveBeenCalledWith('s1')
    expect(registry.get('s1')).toBeUndefined()
    ps.close()
  })

  it('onSessionClosed NOT invoked when SDK dies (onSessionDead path)', async () => {
    const onSessionClosed = vi.fn()
    const onSessionDead = vi.fn()
    const registry = new SessionRegistry({ idleTimeoutMs: 0, onSessionClosed, onSessionDead })
    const { factory, crash } = makeFakeQueryFactory()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
      queryFactory: factory,
    })
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    crash(new Error('SDK exploded'))
    await new Promise((r) => setTimeout(r, 20))
    expect(onSessionDead).toHaveBeenCalled()
    expect(onSessionClosed).not.toHaveBeenCalled()
    consoleSpy.mockRestore()
  })

  it('idle TTL auto-closes after idleTimeoutMs', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    expect(registry.get('s1')).toBeDefined()
    // idle 50ms + close 超时 500ms = 等待 700ms 确保 session 被清理
    await new Promise((r) => setTimeout(r, 700))
    expect(registry.get('s1')).toBeUndefined()
  })

  it('idleTimeoutMs=0 disables idle TTL', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    await new Promise((r) => setTimeout(r, 50))
    expect(registry.get('s1')).toBeDefined()
    ps.close()
  })

  it('touch refreshes idle TTL', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    await new Promise((r) => setTimeout(r, 30))
    registry.touch('s1')
    await new Promise((r) => setTimeout(r, 30))
    expect(registry.get('s1')).toBeDefined()
    ps.close()
  })

  // ─── registerPlaceholder + preparing 状态 ─────────────────────────────

  it('registerPlaceholder creates entry with preparing status', () => {
    const registry = new SessionRegistry()
    const entry = registry.registerPlaceholder('s1')
    expect(entry.sessionId).toBe('s1')
    expect(entry.status).toBe('preparing')
    expect(entry.session).toBeNull()
    expect(entry.turnQueue).toBeNull()
    expect(entry.buffer).toBeDefined()
    expect(registry.get('s1')).toBe(entry)
    expect(registry.activeCount).toBe(1)
  })

  it('registerPlaceholder throws if sessionId already exists', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    expect(() => registry.registerPlaceholder('s1')).toThrow('Session already exists')
  })

  it('registerPlaceholder throws if session already opened', () => {
    const registry = new SessionRegistry()
    const ps = makePromptStream()
    registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    expect(() => registry.registerPlaceholder('s1')).toThrow('Session already exists')
    ps.close()
  })

  it('enqueue skips when turnQueue is null (preparing status)', () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    // 不应抛出异常
    registry.enqueue('s1', {
      id: 1,
      task_id: 'i1',
      type: 'comment',
      author_id: 'u1',
      author_type: 'human',
      created_at: Date.now(),
      content: 'test',
    })
    // entry 仍然存在
    expect(registry.get('s1')).toBeDefined()
    expect(registry.get('s1')!.status).toBe('preparing')
  })

  it('close works on preparing entry', async () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    await registry.close('s1')
    expect(registry.get('s1')).toBeUndefined()
    expect(registry.activeCount).toBe(0)
  })

  it('interrupt throws SessionNotReady on preparing entry', async () => {
    const registry = new SessionRegistry()
    registry.registerPlaceholder('s1')
    await expect(registry.interrupt('s1')).rejects.toThrow('Session s1 is still preparing')
  })

  it('openSession reuses preparing entry', () => {
    const registry = new SessionRegistry()
    const placeholder = registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    const ps = makePromptStream()
    const entry = registry.openSession({
      sessionId: 's1',
      agentId: 'a1',
      taskId: 'i1',
      options: {} as never,
      prompt: ps,
    })
    // 应该复用同一个 entry 对象
    expect(entry).toBe(placeholder)
    expect(entry.status).toBe('idle')
    expect(entry.agentId).toBe('a1')
    expect(entry.taskId).toBe('i1')
    expect(entry.session).toBeDefined()
    expect(entry.turnQueue).toBeDefined()
    ps.close()
  })

  it('openSession with preparing entry does not create new buffer', () => {
    const registry = new SessionRegistry()
    const placeholder = registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    const bufferBefore = placeholder.buffer
    const ps = makePromptStream()
    const entry = registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: ps,
    })
    // buffer 应该是同一个对象
    expect(entry.buffer).toBe(bufferBefore)
    ps.close()
  })

  it('idle TTL auto-closes preparing entry', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 50 })
    registry.registerPlaceholder('s1')
    expect(registry.get('s1')).toBeDefined()
    await new Promise((r) => setTimeout(r, 80))
    expect(registry.get('s1')).toBeUndefined()
  })
})

describe('attachTurnQueue (turnQueue 生命周期收口)', () => {
  it('创建并挂载 turnQueue 到 preparing entry，initialEvents 已入队', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    const events = [
      {
        id: 1,
        task_id: 'i1',
        type: 'comment',
        author_id: 'u',
        author_type: 'human',
        created_at: 1,
        content: 'a',
      },
      {
        id: 2,
        task_id: 'i1',
        type: 'comment',
        author_id: 'u',
        author_type: 'human',
        created_at: 2,
        content: 'b',
      },
    ] as never
    const q = registry.attachTurnQueue('s1', events)
    expect(q).toBeDefined()
    // 挂到 entry（同一引用）
    expect(registry.get('s1')!.turnQueue).toBe(q)
    // initialEvents 已 push（drainAll 取出验证顺序与数量）
    const drained = await q.drainAll()
    expect(drained).toHaveLength(2)
    expect(drained[0].event.id).toBe(1)
    expect(drained[1].event.id).toBe(2)
  })

  it('entry 不存在时抛错', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    expect(() => registry.attachTurnQueue('unknown', [])).toThrow(/not found/i)
  })

  it('turnQueue 已挂载时抛错（防重复挂载）', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    expect(() => registry.attachTurnQueue('s1', [])).toThrow(/already attached/i)
  })

  it('挂载后 entry 仍为 preparing 状态（attach 不改变 status）', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    expect(registry.get('s1')!.status).toBe('preparing')
  })
})

describe('openSession 强制 attach 收口（防延迟挂载回归）', () => {
  it('复用 preparing entry 但未 attach turnQueue → 抛错（强制早挂载）', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    expect(() =>
      registry.openSession({
        sessionId: 's1',
        options: {} as never,
        prompt: makePromptStream(),
      }),
    ).toThrow(/not attached/i)
  })

  it('复用 preparing entry 且已 attach turnQueue → 正常 openSession', () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    registry.registerPlaceholder('s1')
    registry.attachTurnQueue('s1', [])
    const entry = registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
    })
    expect(entry.status).toBe('idle')
    expect(entry.turnQueue).toBeDefined()
  })

  it('新建路径（无 placeholder）内部自动 attach，initialEvents 已入队', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    const entry = registry.openSession({
      sessionId: 's1',
      options: {} as never,
      prompt: makePromptStream(),
      initialEvents: [
        {
          id: 1,
          task_id: 'i1',
          type: 'comment',
          author_id: 'u',
          author_type: 'human',
          created_at: 1,
          content: 'a',
        } as never,
      ],
    })
    expect(entry.status).toBe('idle')
    expect(entry.turnQueue).toBeDefined()
    const drained = await entry.turnQueue.drainAll()
    expect(drained).toHaveLength(1)
  })
})
