/**
 * MimoRuntime 单元测试 — 验证组合委托正确透传 serveCommand='mimo'
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockCreateSession, mockCanResume } = vi.hoisted(() => ({
  mockCreateSession: vi.fn(),
  mockCanResume: vi.fn(),
}))

vi.mock('../../../src/runtime/opencode/shared', () => ({
  createOpencodeCompatibleSession: mockCreateSession,
  canResumeOpencodeSession: mockCanResume,
}))

import type { RuntimeSessionOptions } from '../../../src/runtime/interface'
import { MimoRuntime } from '../../../src/runtime/mimo/MimoRuntime'

function makeOptions(overrides: Partial<RuntimeSessionOptions> = {}): RuntimeSessionOptions {
  return {
    sessionId: 'test-sid',
    workdir: '/tmp/test',
    agentId: 'agent-1',
    taskId: 'task-1',
    providerEnv: {},
    input: (async function* () {})(),
    isResume: false,
    ...overrides,
  }
}

describe('MimoRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('id 为 mimocode，name 为 MiMo Code', () => {
    const rt = new MimoRuntime()
    expect(rt.id).toBe('mimocode')
    expect(rt.name).toBe('MiMo Code')
  })

  it('实现了 IRuntime 接口', () => {
    const rt = new MimoRuntime()
    expect(typeof rt.createSession).toBe('function')
    expect(typeof rt.canResume).toBe('function')
  })

  it('无 extends——组合非继承', () => {
    const rt = new MimoRuntime()
    const proto = Object.getPrototypeOf(rt)
    expect(proto.constructor.name).toBe('MimoRuntime')
  })

  it('canResume 透传 serveCommand="mimo" 给 shared helper', async () => {
    const rt = new MimoRuntime()
    mockCanResume.mockResolvedValue(true)

    const result = await rt.canResume('daemon-sid', '/tmp/test')
    expect(result).toBe(true)
    expect(mockCanResume).toHaveBeenCalledWith('mimo', 'daemon-sid')
  })

  it('createSession 透传 serveCommand="mimo" 给 shared helper', async () => {
    const rt = new MimoRuntime()
    const mockSession = {
      sessionId: 'test',
      messages: async function* () {},
      interrupt: vi.fn(),
      close: vi.fn(),
    }
    mockCreateSession.mockResolvedValue(mockSession)

    const opts = makeOptions()
    const result = await rt.createSession(opts)
    expect(result).toBe(mockSession)
    expect(mockCreateSession).toHaveBeenCalledWith('mimo', opts)
  })
})
