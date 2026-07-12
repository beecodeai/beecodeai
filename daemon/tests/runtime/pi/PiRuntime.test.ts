/**
 * PiRuntime 单元测试
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks ─────────────────────────────────────────────────

let mockSpawnPid = 12345
const { mockSpawn } = vi.hoisted(() => ({ mockSpawn: vi.fn() }))

vi.mock('node:child_process', () => ({ spawn: (...args: unknown[]) => mockSpawn(...args) }))

vi.mock('../../../src/services/model-utils.js', () => ({
  parseModelWithContextWindow: vi.fn((raw: string) => ({
    clean: raw.replace(/\[\d+[km]\]$/i, '').trim(),
    contextWindow: 1_000_000,
  })),
}))

vi.mock('../../../src/services/runtime-env.js', () => ({
  buildRuntimeEnv: vi.fn(
    (opts: { agentId?: string; taskId?: string; extra?: Record<string, string> }) => ({
      HOME: '/home/test',
      PATH: '/daemon/bin:/usr/bin',
      ...opts.extra,
      BEECODEAI_AGENT_ID: opts.agentId ?? '',
      BEECODEAI_TASK_ID: opts.taskId ?? '',
    }),
  ),
}))

vi.mock('../../../src/services/system-prompt.js', () => ({
  buildSystemPrompt: vi.fn(
    (ctx: unknown) => `[System: agent=${(ctx as Record<string, string>).agent}]`,
  ),
}))

import type { RuntimeSessionOptions } from '../../../src/runtime/interface'
import { PiRuntime } from '../../../src/runtime/pi/PiRuntime'

// ─── mock helpers ──────────────────────────────────────────────────

function makeMockChildProcess(pid?: number | null) {
  const effectivePid = pid === null ? undefined : (pid ?? mockSpawnPid)
  const listeners: Record<string, Array<(...args: unknown[]) => void>> = {}
  const stdoutListeners: Record<string, Array<(...args: unknown[]) => void>> = {}

  const on = vi.fn((event: string, handler: (...args: unknown[]) => void) => {
    if (!listeners[event]) listeners[event] = []
    listeners[event]!.push(handler)
  })

  const mockChild = {
    pid: effectivePid,
    stdout: {
      on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        if (!stdoutListeners[event]) stdoutListeners[event] = []
        stdoutListeners[event]!.push(handler)
      }),
    },
    stderr: { on: vi.fn() },
    stdin: { write: vi.fn(), on: vi.fn() },
    on,
    kill: vi.fn(),
    exitCode: null as number | null,
    // 模拟 Pi CLI 启动成功：发射就绪 JSON 行到 stdout
    _simulateReady() {
      const handlers = stdoutListeners.data ?? []
      for (const h of handlers) {
        h(Buffer.from('{"type":"response","id":"init","success":true}\n'))
      }
    },
  }

  return mockChild
}

function makeOptions(overrides?: Partial<RuntimeSessionOptions>): RuntimeSessionOptions {
  return {
    sessionId: 'ses-001',
    workdir: '/tmp/work',
    agentId: 'agent-1',
    taskId: 'task-1',
    providerEnv: { DEEPSEEK_API_KEY: 'sk-test-key', DEEPSEEK_MODEL: 'deepseek-v4-pro[1m]' },
    isResume: false,
    ...overrides,
  }
}

// 辅助函数：创建 mock + spawn + 触发就绪信号
async function createSessionWithMock(opts: RuntimeSessionOptions) {
  const childProc = makeMockChildProcess()
  mockSpawn.mockReturnValue(childProc)
  // spawn 后立即在 microtask 中模拟就绪（此时 spawnPiCli 已注册 stdout.on('data',...)）
  queueMicrotask(() => childProc._simulateReady())
  return new PiRuntime().createSession(opts)
}

// ─── tests ────────────────────────────────────────────────────────

describe('PiRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSpawnPid = 12345
  })

  it('id 和 name', () => {
    const runtime = new PiRuntime()
    expect(runtime.id).toBe('pi')
    expect(runtime.name).toBe('Pi')
  })

  it('capabilities', () => {
    const runtime = new PiRuntime()
    expect(runtime.capabilities).toEqual({
      processIsolation: 'attach-pid',
      hardKill: true,
      resourceStats: true,
    })
  })

  describe('createSession: spawn 参数', () => {
    it('DeepSeek provider → CLI args 正确', async () => {
      await createSessionWithMock(makeOptions())

      const cliArgs = mockSpawn.mock.calls[0]![1] as string[]
      expect(cliArgs).toContain('--mode')
      expect(cliArgs).toContain('rpc')
      const provIdx = cliArgs.indexOf('--provider')
      expect(cliArgs[provIdx + 1]).toBe('deepseek')
      const modelIdx = cliArgs.indexOf('--model')
      expect(cliArgs[modelIdx + 1]).toBe('deepseek-v4-pro')
      expect(cliArgs).toContain('--no-session')
    })

    it('有 agentContext 时注入 --append-system-prompt', async () => {
      await createSessionWithMock(
        makeOptions({
          agentContext: {
            agent: { id: 'agent-1', display_name: 'Test', description: 'test' },
            repo: {
              id: 'r1',
              repo_type: 'github',
              git_url: null,
              branch: 'main',
              description: null,
              subdirectory: null,
              local_path: null,
            },
          },
        }),
      )

      const cliArgs = mockSpawn.mock.calls[0]![1] as string[]
      const idx = cliArgs.indexOf('--append-system-prompt')
      expect(idx).not.toBe(-1)
      expect(cliArgs[idx + 1]).toContain('[System:')
    })

    it('buildRuntimeEnv 注入 BEECODEAI_AGENT_ID/TASK_ID', async () => {
      await createSessionWithMock(makeOptions())
      const spawnOpts = mockSpawn.mock.calls[0]![2] as { env: Record<string, string> }
      expect(spawnOpts.env.BEECODEAI_AGENT_ID).toBe('agent-1')
      expect(spawnOpts.env.BEECODEAI_TASK_ID).toBe('task-1')
    })

    it('buildRuntimeEnv 注入了 bin PATH', async () => {
      await createSessionWithMock(makeOptions())
      const spawnOpts = mockSpawn.mock.calls[0]![2] as { env: Record<string, string> }
      expect(spawnOpts.env.PATH).toContain('/daemon/bin')
    })

    it('Anthropic provider', async () => {
      await createSessionWithMock(
        makeOptions({
          providerEnv: { ANTHROPIC_AUTH_TOKEN: 'ant-key', ANTHROPIC_MODEL: 'claude-opus-4-8' },
        }),
      )
      const cliArgs = mockSpawn.mock.calls[0]![1] as string[]
      expect(cliArgs[cliArgs.indexOf('--provider') + 1]).toBe('anthropic')
      expect(cliArgs[cliArgs.indexOf('--model') + 1]).toBe('claude-opus-4-8')
    })

    it('OpenAI provider', async () => {
      await createSessionWithMock(
        makeOptions({ providerEnv: { OPENAI_API_KEY: 'sk', OPENAI_MODEL: 'gpt-5.1' } }),
      )
      const cliArgs = mockSpawn.mock.calls[0]![1] as string[]
      expect(cliArgs[cliArgs.indexOf('--provider') + 1]).toBe('openai')
    })

    it('无 provider → throw', async () => {
      await expect(createSessionWithMock(makeOptions({ providerEnv: {} }))).rejects.toThrow(
        'No supported provider',
      )
    })

    it('pid 为 undefined → fail-fast throw', async () => {
      const childProc = makeMockChildProcess(null)
      mockSpawn.mockReturnValue(childProc)
      await expect(new PiRuntime().createSession(makeOptions())).rejects.toThrow(
        'spawn returned without pid',
      )
    })
  })

  describe('createSession: 就绪检测', () => {
    it('Pi CLI 退出前未就绪 → throw', async () => {
      const childProc = makeMockChildProcess()
      mockSpawn.mockReturnValue(childProc)
      // 不发就绪信号，直接标记进程退出
      queueMicrotask(() => {
        childProc.exitCode = 1
        const exitHandlers = childProc.on.mock.calls
          .filter((c: unknown[]) => c[0] === 'exit')
          .map((c: unknown[]) => c[1] as (...args: unknown[]) => void)
        for (const h of exitHandlers) h(1, null)
      })

      await expect(new PiRuntime().createSession(makeOptions())).rejects.toThrow(
        'Pi CLI failed to start',
      )
    })
  })

  describe('createSession: resourceScope', () => {
    it('有 resourceScope → attachPid', async () => {
      const childProc = makeMockChildProcess()
      mockSpawn.mockReturnValue(childProc)
      queueMicrotask(() => childProc._simulateReady())
      const attachPid = vi.fn()
      await new PiRuntime().createSession(makeOptions({ resourceScope: { attachPid } as never }))
      expect(attachPid).toHaveBeenCalledWith(12345)
    })

    it('attachPid 失败 → throw + stop（fail-closed）', async () => {
      const childProc = makeMockChildProcess()
      mockSpawn.mockReturnValue(childProc)
      queueMicrotask(() => childProc._simulateReady())
      const attachPid = vi.fn().mockImplementation(() => {
        throw new Error('cgroup fail')
      })
      await expect(
        new PiRuntime().createSession(makeOptions({ resourceScope: { attachPid } as never })),
      ).rejects.toThrow('attachPid failed for pid=12345')
      expect(childProc.kill).toHaveBeenCalledWith('SIGTERM')
    })
  })
})
