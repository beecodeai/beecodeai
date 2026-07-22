/**
 * GooseRuntime 单元测试
 *
 * 验证 P2c：capabilities 声明为 attach-pid，createSession 把 resourceScope
 * 透传给 createGooseConnection（主进程与 terminal 均在其中接入 cgroup）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { GooseRuntime } from '../../../src/runtime/goose/GooseRuntime'
import type { RuntimeSessionOptions } from '../../../src/runtime/interface'

const mockCreateGooseConnection = vi.hoisted(() => vi.fn())

vi.mock('../../../src/runtime/goose/client-connection', () => ({
  createGooseConnection: mockCreateGooseConnection,
}))

function createMockScope(
  overrides: Partial<import('../../../src/resources/interface').RuntimeResourceScope> = {},
): import('../../../src/resources/interface').RuntimeResourceScope {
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

function mockConnection() {
  return {
    conn: {
      newSession: vi.fn().mockResolvedValue({ sessionId: 'goose-session-1' }),
      loadSession: vi.fn().mockResolvedValue(undefined),
      extMethod: vi.fn().mockResolvedValue(undefined),
    },
    proc: { kill: vi.fn(), on: vi.fn(), off: vi.fn(), exitCode: null },
    terminalManager: { shutdown: vi.fn() },
    onUpdate: vi.fn(),
  }
}

const baseOpts: RuntimeSessionOptions = {
  sessionId: 'test-session',
  workdir: '/tmp/test',
  agentId: 'test-agent',
  taskId: 'test-task',
  providerEnv: {
    OPENAI_API_KEY: 'test-key',
    OPENAI_BASE_URL: 'https://provider.test/v1',
    OPENAI_MODEL: 'gpt-4',
  },
  isResume: false,
  input: (async function* () {})(),
}

beforeEach(() => {
  vi.clearAllMocks()
  mockCreateGooseConnection.mockResolvedValue(mockConnection())
})

describe('GooseRuntime resourceScope 接入', () => {
  it('capabilities 声明为 attach-pid', () => {
    const runtime = new GooseRuntime()
    expect(runtime.capabilities).toEqual({
      processIsolation: 'attach-pid',
      hardKill: true,
      resourceStats: true,
    })
  })

  it('createSession 把 resourceScope 透传给 createGooseConnection', async () => {
    const scope = createMockScope()
    const runtime = new GooseRuntime()

    await runtime.createSession({ ...baseOpts, resourceScope: scope })

    expect(mockCreateGooseConnection).toHaveBeenCalledWith(expect.anything(), '/tmp/test', scope)
  })

  it('无 resourceScope 时正常创建 session（Noop/未接入兼容）', async () => {
    const runtime = new GooseRuntime()
    const session = await runtime.createSession({ ...baseOpts })
    expect(session).toBeDefined()
    expect(mockCreateGooseConnection).toHaveBeenCalledWith(
      expect.anything(),
      '/tmp/test',
      undefined,
    )
  })
})
