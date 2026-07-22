/**
 * PiRuntime 单元测试 — 使用 Pi 官方 RpcClient
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

// ─── hoisted mocks ─────────────────────────────────────────────────

let rpcOpts: Record<string, unknown> | undefined
const rpcMock = {
  start: vi.fn().mockResolvedValue(undefined),
  stop: vi.fn().mockResolvedValue(undefined),
  onEvent: vi.fn(() => () => {}),
  prompt: vi.fn().mockResolvedValue(undefined),
  steer: vi.fn().mockResolvedValue(undefined),
  abort: vi.fn().mockResolvedValue(undefined),
  process: { pid: 12345 as number | null },
}
const mockListSessions = vi.fn()

vi.mock('@earendil-works/pi-coding-agent', () => ({
  RpcClient: vi.fn(function (this: Record<string, unknown>, opts: Record<string, unknown>) {
    rpcOpts = opts
    Object.assign(this, rpcMock)
  }),
  SessionManager: { list: mockListSessions },
}))

vi.mock('../../../src/services/model-utils.js', () => ({
  parseModelWithContextWindow: vi.fn((raw: string) => ({
    clean: raw.replace(/\[\d+[km]\]$/i, '').trim(),
    contextWindow: 1_000_000,
  })),
}))

vi.mock('../../../src/services/runtime-env.js', () => ({
  buildRuntimeEnv: vi.fn(
    (o: { agentId?: string; taskId?: string; extra?: Record<string, string> }) => ({
      HOME: '/home/test',
      PATH: '/daemon/bin:/usr/bin',
      ...o.extra,
      BEECODEAI_AGENT_ID: o.agentId ?? '',
      BEECODEAI_TASK_ID: o.taskId ?? '',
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

function makeOptions(overrides?: Partial<RuntimeSessionOptions>): RuntimeSessionOptions {
  return {
    sessionId: 'ses-001',
    workdir: '/tmp/work',
    agentId: 'agent-1',
    taskId: 'task-1',
    providerEnv: {
      OPENAI_API_KEY: 'sk-test',
      OPENAI_BASE_URL: 'https://provider.test/v1',
      OPENAI_MODEL: 'deepseek-v4-pro[1m]',
    },
    isResume: false,
    ...overrides,
  }
}

describe('PiRuntime', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rpcOpts = undefined
    rpcMock.start = vi.fn().mockResolvedValue(undefined)
    rpcMock.stop = vi.fn().mockResolvedValue(undefined)
    rpcMock.onEvent = vi.fn(() => () => {})
    rpcMock.prompt = vi.fn().mockResolvedValue(undefined)
    rpcMock.abort = vi.fn().mockResolvedValue(undefined)
    rpcMock.process = { pid: 12345 }
    mockListSessions.mockReset()
  })

  it('id + name + capabilities', () => {
    const r = new PiRuntime()
    expect(r.id).toBe('pi')
    expect(r.name).toBe('Pi')
    expect(r.capabilities).toEqual({
      processIsolation: 'attach-pid',
      hardKill: true,
      resourceStats: true,
    })
  })

  describe('createSession', () => {
    it('DeepSeek → provider=deepseek, model=deepseek-v4-pro', async () => {
      await new PiRuntime().createSession(makeOptions())
      expect(rpcOpts!.provider).toBe('deepseek')
      expect(rpcOpts!.model).toBe('deepseek-v4-pro')
      expect(rpcOpts!.args).not.toContain('--no-session')
      expect(rpcOpts!.args).toEqual(
        expect.arrayContaining(['--session-id', 'ses-001', '--session-dir']),
      )
    })

    it('OPENAI_API_KEY + deepseek model → deepseek provider', async () => {
      await new PiRuntime().createSession(
        makeOptions({
          providerEnv: {
            OPENAI_API_KEY: 'sk',
            OPENAI_BASE_URL: 'https://provider.test/v1',
            OPENAI_MODEL: 'deepseek-v4-pro',
          },
        }),
      )
      expect(rpcOpts!.provider).toBe('deepseek')
      expect((rpcOpts!.env as Record<string, string>).DEEPSEEK_API_KEY).toBe('sk')
    })

    it('ANTHROPIC_AUTH_TOKEN + deepseek model → deepseek provider', async () => {
      await new PiRuntime().createSession(
        makeOptions({
          providerEnv: {
            ANTHROPIC_AUTH_TOKEN: 'ak',
            ANTHROPIC_BASE_URL: 'https://provider.test/v1',
            ANTHROPIC_MODEL: 'deepseek-v4-pro',
          },
        }),
      )
      expect(rpcOpts!.provider).toBe('deepseek')
      expect((rpcOpts!.env as Record<string, string>).DEEPSEEK_API_KEY).toBe('ak')
    })

    it('ANTHROPIC_AUTH_TOKEN + claude model → anthropic provider', async () => {
      await new PiRuntime().createSession(
        makeOptions({
          providerEnv: {
            ANTHROPIC_AUTH_TOKEN: 'ak',
            ANTHROPIC_BASE_URL: 'https://provider.test/v1',
            ANTHROPIC_MODEL: 'claude-opus-4-8',
          },
        }),
      )
      expect(rpcOpts!.provider).toBe('anthropic')
    })

    it('agentContext → --append-system-prompt', async () => {
      await new PiRuntime().createSession(
        makeOptions({
          agentContext: {
            agent: { id: 'a1', display_name: 'T', description: 't' },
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
      expect((rpcOpts!.args as string[]).includes('--append-system-prompt')).toBe(true)
    })

    it('buildRuntimeEnv identity + bin PATH', async () => {
      await new PiRuntime().createSession(makeOptions())
      const env = rpcOpts!.env as Record<string, string>
      expect(env.BEECODEAI_AGENT_ID).toBe('agent-1')
      expect(env.PATH).toContain('/daemon/bin')
    })

    it('无 provider → throw', async () => {
      await expect(new PiRuntime().createSession(makeOptions({ providerEnv: {} }))).rejects.toThrow(
        'No supported provider',
      )
    })

    it('resourceScope → attachPid', async () => {
      const attachPid = vi.fn()
      await new PiRuntime().createSession(makeOptions({ resourceScope: { attachPid } as never }))
      expect(attachPid).toHaveBeenCalledWith(12345)
    })

    it('attachPid 失败 → stop + throw', async () => {
      const attachPid = vi.fn().mockRejectedValue(new Error('cgroup fail'))
      await expect(
        new PiRuntime().createSession(makeOptions({ resourceScope: { attachPid } as never })),
      ).rejects.toThrow('attachPid failed for pid=12345')
      expect(rpcMock.stop).toHaveBeenCalled()
    })

    it('RpcClient.start 失败 → throw', async () => {
      rpcMock.start.mockRejectedValueOnce(new Error('CLI not found'))
      await expect(new PiRuntime().createSession(makeOptions())).rejects.toThrow('CLI not found')
    })

    it('pid null → throw', async () => {
      rpcMock.process = null as unknown as { pid: number | null }
      await expect(new PiRuntime().createSession(makeOptions())).rejects.toThrow('no pid')
    })
  })

  describe('canResume', () => {
    it('在同一 task 私有目录中精确匹配 runtime session ID', async () => {
      mockListSessions.mockResolvedValue([{ id: 'pi-existing' }, { id: 'pi-other' }])

      await expect(new PiRuntime().canResume('pi-existing', '/work', 'task-1')).resolves.toBe(true)

      expect(mockListSessions).toHaveBeenCalledWith(
        '/work',
        expect.stringMatching(/tasks\/task-1\/sessions\/pi$/),
      )
    })

    it('目标 ID 不存在时不恢复', async () => {
      mockListSessions.mockResolvedValue([{ id: 'pi-other' }])

      await expect(new PiRuntime().canResume('pi-missing', '/work', 'task-1')).resolves.toBe(false)
    })
  })
})
