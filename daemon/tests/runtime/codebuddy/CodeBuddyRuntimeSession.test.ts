/**
 * CodeBuddyRuntimeSession — PID attach 到 cgroup 的单元测试
 *
 * 覆盖场景:
 * - resourceScope 注入后，首次 send() 后 attachPid 被调用
 * - PID 不可用（_transport.process.pid === undefined 或 _transport 缺失）
 * - attachPid 失败不抛异常（console.error 记录）
 * - 无 resourceScope 时跳过 attach
 * - _pidAttached 标志确保只 attach 一次
 * - resume session（connect 已调用）同样在首次 send() 后 attach
 */

import { describe, expect, it, vi } from 'vitest'

// mock converter: 把 result 类型消息转换，其他消息跳过
vi.mock('../../../src/runtime/codebuddy/converter', () => ({
  convertCodeBuddyMessage: vi.fn((msg: Record<string, unknown>) => {
    if (msg.type === 'result') return { type: 'result', subtype: 'success' }
    return null
  }),
}))

// mock toSDKMessage: 直接返回输入
vi.mock('../../../src/runtime/types', () => ({
  toSDKMessage: vi.fn((msg: unknown) => msg),
}))

// mock @tencent-ai/agent-sdk：session 含 _transport.process.pid，
// 确保 CodeBuddyRuntime.createSession() 内部的 PID attach 路径可用。
vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: vi.fn(() => ({
    sessionId: 'cb-sess-1',
    _transport: { process: { pid: 12345 } },
    send: vi.fn().mockResolvedValue(undefined),
    stream: vi.fn().mockReturnValue(
      (async function* () {
        yield { type: 'result' }
      })(),
    ),
    close: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    getPermissionMode: vi.fn().mockReturnValue('bypassPermissions'),
    setPermissionMode: vi.fn().mockResolvedValue(undefined),
    getModel: vi.fn().mockReturnValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
  })),
  unstable_v2_resumeSession: vi.fn((id: string) => ({
    sessionId: id,
    _transport: { process: { pid: 12345 } },
    send: vi.fn().mockResolvedValue(undefined),
    stream: vi.fn().mockReturnValue(
      (async function* () {
        yield { type: 'result' }
      })(),
    ),
    close: vi.fn(),
    connect: vi.fn().mockResolvedValue(undefined),
    interrupt: vi.fn().mockResolvedValue(undefined),
    getPermissionMode: vi.fn().mockReturnValue('bypassPermissions'),
    setPermissionMode: vi.fn().mockResolvedValue(undefined),
    getModel: vi.fn().mockReturnValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
  })),
}))

import type { Session } from '@tencent-ai/agent-sdk'
import type { RuntimeResourceScope } from '../../../src/resources/interface'
import { CodeBuddyRuntimeSession } from '../../../src/runtime/codebuddy/CodeBuddyRuntimeSession'

// ─── helpers ──────────────────────────────────────────────────────

/** 构造带 _transport.process.pid 的 mock Session */
function mockCbSession(pid?: number): Session {
  const transport: Record<string, unknown> = {}
  if (pid !== undefined) {
    transport.process = { pid }
  }
  return {
    sessionId: 'cb-sess-1',
    _transport: transport,
    send: vi.fn().mockResolvedValue(undefined),
    stream: vi.fn().mockReturnValue(
      (async function* () {
        yield { type: 'result' }
      })(),
    ),
    close: vi.fn(),
    interrupt: vi.fn().mockResolvedValue(undefined),
    connect: vi.fn().mockResolvedValue(undefined),
    getPermissionMode: vi.fn().mockReturnValue('bypassPermissions'),
    setPermissionMode: vi.fn().mockResolvedValue(undefined),
    getModel: vi.fn().mockReturnValue(undefined),
    setModel: vi.fn().mockResolvedValue(undefined),
  } as unknown as Session
}

/** 构造 mock RuntimeResourceScope */
function mockScope(overrides: Partial<RuntimeResourceScope> = {}): RuntimeResourceScope {
  return {
    sessionId: 'test-session',
    attachPid: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn().mockResolvedValue(undefined),
    stats: vi.fn().mockResolvedValue({
      cpuUsageUsec: 0,
      cpuThrottledUsec: 0,
      cpuNrThrottled: 0,
      memoryCurrent: 0,
      memoryPeak: 0,
      pidsCurrent: 0,
      ioStats: [],
    }),
    close: vi.fn().mockResolvedValue(undefined),
    isAlive: vi.fn().mockResolvedValue(true),
    ...overrides,
  }
}

/** 构造单条文本消息的 input 流 */
function singleTextInput(
  text: string,
): AsyncIterable<{ message: { content: Array<{ type: 'text'; text: string }> } }> {
  return (async function* () {
    yield { message: { content: [{ type: 'text', text }] } }
  })()
}

/** 构造多条消息的 input 流（测试多轮不重复 attach） */
function multiTextInput(
  messages: string[],
): AsyncIterable<{ message: { content: Array<{ type: 'text'; text: string }> } }> {
  return (async function* () {
    for (const text of messages) {
      yield { message: { content: [{ type: 'text', text }] } }
    }
  })()
}

/** 构造空的 input 流（测试无 send 时不 attach） */
function emptyInput(): AsyncIterable<never> {
  return (async function* () {})()
}

// ─── 消费 messages 到结束的辅助函数 ──────────────────────────────
async function drainMessages(session: CodeBuddyRuntimeSession): Promise<void> {
  try {
    for await (const _ of session.messages()) {
      // drain
    }
  } catch {
    // ignore stream errors
  }
}

// ═══ 测试用例 ═══════════════════════════════════════════════════

describe('CodeBuddyRuntimeSession PID attach', () => {
  it('首次 send() 后调用 resourceScope.attachPid(正确的 PID)', async () => {
    const scope = mockScope()
    const cbSession = mockCbSession(12345)
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: singleTextInput('hello'),
      resourceScope: scope,
    })

    await drainMessages(session)

    expect(scope.attachPid).toHaveBeenCalledOnce()
    expect(scope.attachPid).toHaveBeenCalledWith(12345)
  })

  it('PID 为 0 时也正常 attach（PID 0 是合法 PID）', async () => {
    const scope = mockScope()
    const cbSession = mockCbSession(0)
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: singleTextInput('hello'),
      resourceScope: scope,
    })

    await drainMessages(session)

    expect(scope.attachPid).toHaveBeenCalledWith(0)
  })

  it('PID 不可用（_transport 无 process 字段）时 fail-closed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const scope = mockScope()
    const cbSession = mockCbSession() // pid = undefined → process 字段不存在
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: singleTextInput('hello'),
      resourceScope: scope,
    })

    await drainMessages(session)

    expect(scope.attachPid).not.toHaveBeenCalled()
    // fail-closed：有 resourceScope 但 PID 不可用 → close session
    expect(cbSession.close).toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('PID not available'))
    errorSpy.mockRestore()
  })

  it('PID 不可用（_transport 为 undefined）时 fail-closed', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const scope = mockScope()
    const closeSpy = vi.fn()
    const cbSession = {
      sessionId: 'cb-sess-no-transport',
      send: vi.fn().mockResolvedValue(undefined),
      stream: vi.fn().mockReturnValue(
        (async function* () {
          yield { type: 'result' }
        })(),
      ),
      close: closeSpy,
      interrupt: vi.fn().mockResolvedValue(undefined),
      connect: vi.fn().mockResolvedValue(undefined),
      getPermissionMode: vi.fn().mockReturnValue('bypassPermissions'),
      setPermissionMode: vi.fn().mockResolvedValue(undefined),
      getModel: vi.fn().mockReturnValue(undefined),
      setModel: vi.fn().mockResolvedValue(undefined),
      // 注意：没有 _transport 字段
    } as unknown as Session
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: singleTextInput('hello'),
      resourceScope: scope,
    })

    await drainMessages(session)

    expect(scope.attachPid).not.toHaveBeenCalled()
    // fail-closed：close session
    expect(closeSpy).toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('PID not available'))
    errorSpy.mockRestore()
  })

  it('attachPid 失败时 fail-closed：关闭 session 并产出 error result', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const scope = mockScope({
      attachPid: vi.fn().mockRejectedValue(new Error('EACCES cgroup.procs')),
    })
    const cbSession = mockCbSession(12345)
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: singleTextInput('hello'),
      resourceScope: scope,
    })

    // drainMessages 不应抛异常（generator return 而非 throw）
    await drainMessages(session)

    expect(scope.attachPid).toHaveBeenCalledOnce()
    // fail-closed：关闭了 cbSession（杀掉 CLI 进程）
    expect(cbSession.close).toHaveBeenCalled()
    // 记录了错误日志
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('attachPid failed'))
    errorSpy.mockRestore()
  })

  it('无 resourceScope 时跳过 attach，正常消费消息', async () => {
    const cbSession = mockCbSession(12345)
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: singleTextInput('hello'),
      // resourceScope 未传入
    })

    await drainMessages(session)

    // send 仍被调用（正常消费）
    expect(cbSession.send).toHaveBeenCalledOnce()
    expect(cbSession.send).toHaveBeenCalledWith('hello')
  })

  it('多轮 send 只 attach 一次（_pidAttached 标志）', async () => {
    const scope = mockScope()
    const cbSession = mockCbSession(12345)
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: multiTextInput(['hello', 'world', 'third']),
      resourceScope: scope,
    })

    await drainMessages(session)

    // 3 次 send，但 attachPid 只调用 1 次
    expect(cbSession.send).toHaveBeenCalledTimes(3)
    expect(scope.attachPid).toHaveBeenCalledOnce()
  })

  it('空 input 流不会尝试 attach（无 send 调用）', async () => {
    const scope = mockScope()
    const cbSession = mockCbSession(12345)
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: emptyInput(),
      resourceScope: scope,
    })

    await drainMessages(session)

    // 无 send → 无 attach
    expect(cbSession.send).not.toHaveBeenCalled()
    expect(scope.attachPid).not.toHaveBeenCalled()
  })

  it('resume session（connect 已在外层调用）同样在首次 send() 后 attach', async () => {
    // resume 场景：connect 在 createSession() 中已调用，cbSession._transport.process.pid 已可用
    const scope = mockScope()
    // 模拟 resume：transport 已就绪，connect 已被外层调用
    const cbSession = mockCbSession(99999)
    ;(cbSession as any).connect = vi.fn().mockResolvedValue(undefined) // 二次 connect 是 no-op

    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-resume',
      cbSession,
      input: singleTextInput('resume message'),
      resourceScope: scope,
    })

    await drainMessages(session)

    expect(scope.attachPid).toHaveBeenCalledOnce()
    expect(scope.attachPid).toHaveBeenCalledWith(99999)
  })

  it('messages() finally 块调用 cbSession.close()', async () => {
    const cbSession = mockCbSession(12345)
    const session = new CodeBuddyRuntimeSession({
      sessionId: 'sess-1',
      cbSession,
      input: singleTextInput('hello'),
    })

    await drainMessages(session)

    expect(cbSession.close).toHaveBeenCalledOnce()
  })
})

// ═══ CodeBuddyRuntime 透传 resourceScope ════════════════════════

describe('CodeBuddyRuntime resourceScope 透传', () => {
  it('createSession 将 resourceScope 透传，首次 messages 迭代触发 attachPid', async () => {
    const scope = mockScope()

    const { CodeBuddyRuntime } = await import('../../../src/runtime/codebuddy/CodeBuddyRuntime')
    const runtime = new CodeBuddyRuntime()

    const session = await runtime.createSession({
      sessionId: 'sess-1',
      workdir: '/tmp/work',
      agentId: 'agent-1',
      taskId: 'task-1',
      providerEnv: {},
      isResume: false,
      resourceScope: scope,
    } as any)

    // 使用 prompt() 代替旧 input 参数；调度 close 让 messages() 循环自然结束
    await (session as any).prompt({ text: 'test' })
    setTimeout(() => {
      void (session as any).close()
    }, 50)

    // 消费 messages → send() 触发 lazy connect → PID attach
    await drainMessages(session as any)

    // 验证 scope.attachPid 被调用（scope 被正确传递到底层 session）
    expect(scope.attachPid).toHaveBeenCalledOnce()
    expect(scope.attachPid).toHaveBeenCalledWith(12345)
  })
})
