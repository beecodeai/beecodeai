/**
 * ClaudeRuntime resourceScope 接入测试
 *
 * 验证：
 * - capabilities 声明 attach-pid（支持被 cgroup 管控）
 * - createSession 把 opts.resourceScope 透传进 SDK Options（spawnClaudeCodeProcess）
 */

import { describe, expect, it, vi } from 'vitest'

// mock SDK query：捕获传入的 options，不真正 spawn CLI
let capturedOptions: Record<string, unknown> | undefined
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    query: vi.fn((args: { options: Record<string, unknown> }) => {
      capturedOptions = args.options
      const gen = (async function* () {})()
      return Object.assign(gen, { interrupt: vi.fn(), setModel: vi.fn() })
    }),
  }
})

import type { RuntimeResourceScope } from '../../../src/resources/interface'
import { ClaudeRuntime } from '../../../src/runtime/claude/ClaudeRuntime'

function fakeScope(): RuntimeResourceScope {
  return {
    sessionId: 'sess-1',
    async attachPid() {},
    async kill() {},
    async stats() {
      return {
        cpuUsageUsec: 0,
        cpuThrottledUsec: 0,
        cpuNrThrottled: 0,
        memoryCurrent: 0,
        memoryPeak: 0,
        pidsCurrent: 0,
        ioStats: [],
      }
    },
    async close() {},
    async isAlive() {
      return true
    },
  }
}

function baseOpts(scope?: RuntimeResourceScope) {
  return {
    sessionId: 'sess-1',
    workdir: '/work',
    agentId: 'agent-1',
    taskId: 'task-1',
    providerEnv: {},
    input: (async function* () {})(),
    isResume: false,
    ...(scope ? { resourceScope: scope } : {}),
  }
}

describe('ClaudeRuntime resourceScope 接入', () => {
  it('capabilities 声明 attach-pid 隔离能力', () => {
    const runtime = new ClaudeRuntime()
    expect(runtime.capabilities.processIsolation).toBe('attach-pid')
    expect(runtime.capabilities.hardKill).toBe(true)
    expect(runtime.capabilities.resourceStats).toBe(true)
  })

  it('createSession 把 resourceScope 透传到 spawnClaudeCodeProcess', async () => {
    capturedOptions = undefined
    const runtime = new ClaudeRuntime()
    await runtime.createSession(baseOpts(fakeScope()) as never)
    expect(typeof capturedOptions?.spawnClaudeCodeProcess).toBe('function')
  })

  it('createSession 无 resourceScope 时不设 spawnClaudeCodeProcess', async () => {
    capturedOptions = undefined
    const runtime = new ClaudeRuntime()
    await runtime.createSession(baseOpts() as never)
    expect(capturedOptions?.spawnClaudeCodeProcess).toBeUndefined()
  })

  it('新建时 runtime session ID 与 daemon session ID 相同', async () => {
    const session = await new ClaudeRuntime().createSession(baseOpts() as never)
    expect(session.runtimeSessionId).toBe('sess-1')
  })

  it('恢复时用 runtimeSessionId 构造 SDK resume 参数', async () => {
    capturedOptions = undefined
    await new ClaudeRuntime().createSession({
      ...baseOpts(),
      isResume: true,
      runtimeSessionId: 'runtime-session-1',
    } as never)

    expect(capturedOptions?.resume).toBe('runtime-session-1')
  })
})

it('rejects an incomplete Anthropic provider before SDK configuration', async () => {
  await expect(
    new ClaudeRuntime().createSession({
      ...baseOpts(),
      providerEnv: { ANTHROPIC_AUTH_TOKEN: 'secret', ANTHROPIC_MODEL: 'model' },
    } as never),
  ).rejects.toThrow('ANTHROPIC_BASE_URL is required')
})

it.each([
  ['ANTHROPIC_BASE_URL', { ANTHROPIC_AUTH_TOKEN: 'key', ANTHROPIC_MODEL: 'model' }],
  [
    'ANTHROPIC_AUTH_TOKEN',
    { ANTHROPIC_BASE_URL: 'https://provider.test/v1', ANTHROPIC_MODEL: 'model' },
  ],
  [
    'ANTHROPIC_MODEL',
    { ANTHROPIC_BASE_URL: 'https://provider.test/v1', ANTHROPIC_AUTH_TOKEN: 'key' },
  ],
])('reports the actual missing Anthropic key: %s', async (missingKey, providerEnv) => {
  await expect(
    new ClaudeRuntime().createSession({ ...baseOpts(), providerEnv } as never),
  ).rejects.toThrow(`${missingKey} is required`)
})
