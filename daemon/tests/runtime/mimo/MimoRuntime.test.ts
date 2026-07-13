/**
 * MimoRuntime 单元测试 — 验证组合委托正确透传 serveCommand='mimo'
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockCreateSession, mockCanResume, mockExecAsync } = vi.hoisted(() => ({
  mockCreateSession: vi.fn(),
  mockCanResume: vi.fn(),
  mockExecAsync: vi.fn(),
}))

vi.mock('../../../src/runtime/opencode/shared', () => ({
  createOpencodeCompatibleSession: mockCreateSession,
  canResumeOpencodeSession: mockCanResume,
}))

vi.mock('node:child_process', () => ({
  exec: vi.fn(),
}))
vi.mock('node:util', () => ({
  promisify: () => mockExecAsync,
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

  it('canResume 委托给 shared helper（不传 serveCommand）', async () => {
    const rt = new MimoRuntime()
    mockCanResume.mockResolvedValue(true)

    const result = await rt.canResume('daemon-sid', '/tmp/test')
    expect(result).toBe(true)
    expect(mockCanResume).toHaveBeenCalledWith('daemon-sid')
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

  describe('getVersion', () => {
    it('返回 mimo --version 的输出', async () => {
      const rt = new MimoRuntime()
      mockExecAsync.mockResolvedValue({ stdout: '0.1.5\n', stderr: '' })

      const version = await rt.getVersion()
      expect(version).toBe('0.1.5')
      expect(mockExecAsync).toHaveBeenCalledWith('mimo --version')
    })

    it('mimo 未安装时返回 undefined', async () => {
      const rt = new MimoRuntime()
      mockExecAsync.mockRejectedValue(new Error('command not found'))

      const version = await rt.getVersion()
      expect(version).toBeUndefined()
    })

    it('stdout 为空时返回 undefined', async () => {
      const rt = new MimoRuntime()
      mockExecAsync.mockResolvedValue({ stdout: '\n', stderr: '' })

      const version = await rt.getVersion()
      expect(version).toBeUndefined()
    })
  })
})
