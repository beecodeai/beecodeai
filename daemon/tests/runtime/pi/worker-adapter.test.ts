import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedWorkerConfig } from '../../../src/runtime/worker/worker-protocol'

const mocks = vi.hoisted(() => {
  return {
    resolveExternalProduct: vi.fn(),
    rpcOptions: undefined as Record<string, unknown> | undefined,
    rpcRequest: vi.fn(),
    rpcClose: vi.fn(async () => undefined),
    rpcInstances: [] as Array<{ options: Record<string, unknown> }>,
    rpcEchoSessionId: undefined as string | undefined,
    rpcRequestOverride: false,
  }
})

vi.mock('../../../src/runtime/external-product', () => ({
  resolveExternalProduct: mocks.resolveExternalProduct,
}))

vi.mock('../../../src/runtime/pi/rpc-client', () => ({
  PiRpcClient: class {
    options: Record<string, unknown>
    constructor(options: Record<string, unknown>) {
      this.options = options
      mocks.rpcOptions = options
      mocks.rpcInstances.push({ options })
      // 默认握手行为：get_state 回显本次 spawn 绑定的 session id（新会话取 --session-id）。
      if (!mocks.rpcRequestOverride) {
        mocks.rpcRequest.mockImplementation(async (command: Record<string, unknown>) => {
          if (command.type !== 'get_state') return undefined
          const args = (mocks.rpcOptions?.args as string[]) ?? []
          return { sessionId: mocks.rpcEchoSessionId ?? args[args.indexOf('--session-id') + 1] }
        })
      }
    }
    request(command: Record<string, unknown>, timeoutMs?: number) {
      return mocks.rpcRequest(command, timeoutMs)
    }
    close() {
      return mocks.rpcClose()
    }
  },
}))

import {
  classifyPiResumeFailure,
  createPiWorkerSession,
  PiResumeInvalidError,
} from '../../../src/runtime/pi/worker-adapter'

let tempRoot: string

function config(overrides: Partial<ResolvedWorkerConfig> = {}): ResolvedWorkerConfig {
  const merged = {
    sessionId: 335153,
    taskId: 1013,
    agentId: 603396,
    workdir: '/work',
    messageStorePath: '/messages/s1.sqlite',
    provider: 'deepseek',
    modelId: 'deepseek-v4-pro',
    providerEnv: {
      DEEPSEEK_API_KEY: 'secret',
      DEEPSEEK_BASE_URL: 'https://provider.example/v1',
    },
    runtimeEnv: { PATH: '/daemon/bin:/usr/bin' },
    ...overrides,
  }
  return { ...merged, piAgentDir: join(tempRoot, `pi-agent-${merged.sessionId}`) }
}

function writePiSessionFile(piAgentDir: string, runtimeSessionId: string): string {
  const dir = join(piAgentDir, 'sessions', '--work--')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `2026-09-01T00-00-00-000Z_${runtimeSessionId}.jsonl`)
  writeFileSync(path, `${JSON.stringify({ id: runtimeSessionId, cwd: '/work' })}\n{}\n`)
  return path
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'pi-adapter-test-'))
  vi.clearAllMocks()
  mocks.rpcInstances.length = 0
  mocks.rpcOptions = undefined
  mocks.rpcEchoSessionId = undefined
  mocks.rpcRequestOverride = false
  mocks.rpcClose.mockClear()
  mocks.resolveExternalProduct.mockResolvedValue({
    executable: '/usr/local/bin/pi',
    version: '0.84.4',
  })
})

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('Pi Worker adapter', () => {
  it('spawns the external pi CLI in rpc mode with an isolated agent dir', async () => {
    const cfg = config({ systemPrompt: 'system prompt' })
    const session = await createPiWorkerSession(cfg)

    expect(session.runtimeSessionId).toEqual(expect.any(String))
    expect(mocks.resolveExternalProduct).toHaveBeenCalledWith('pi')
    expect(mocks.rpcOptions).toMatchObject({
      executable: '/usr/local/bin/pi',
      cwd: '/work',
    })
    const args = mocks.rpcOptions?.args as string[]
    expect(args[0]).toBe('--mode')
    expect(args[1]).toBe('rpc')
    for (const flag of ['--no-extensions', '--no-prompt-templates', '--no-themes']) {
      expect(args).toContain(flag)
    }
    // deepseek-v4-pro 是无视觉模型：守卫 extension 以显式 flag 注入
    const providerIndex = args.indexOf('--provider')
    expect(args.slice(providerIndex, providerIndex + 4)).toEqual([
      '--provider',
      'deepseek',
      '--model',
      'deepseek-v4-pro',
    ])
    expect(args).toContain('system prompt')
    const sessionIdIndex = args.indexOf('--session-id')
    expect(sessionIdIndex).toBeGreaterThan(0)
    expect(args[sessionIdIndex + 1]).toBe(session.runtimeSessionId)
    expect(mocks.rpcOptions?.env).toEqual({
      PATH: '/daemon/bin:/usr/bin',
      DEEPSEEK_API_KEY: 'secret',
      DEEPSEEK_BASE_URL: 'https://provider.example/v1',
      PI_CODING_AGENT_DIR: cfg.piAgentDir,
    })
    await session.close()
  })

  it('omits the system prompt flag when no system prompt is configured', async () => {
    await createPiWorkerSession(config())
    const args = mocks.rpcOptions?.args as string[]
    expect(args).not.toContain('--append-system-prompt')
  })

  it('writes models.json with the provider material but without secrets', async () => {
    const cfg = config()
    await createPiWorkerSession(cfg)

    const modelsJson = JSON.parse(readFileSync(join(cfg.piAgentDir!, 'models.json'), 'utf8'))
    expect(modelsJson).toEqual({
      providers: {
        deepseek: {
          baseUrl: 'https://provider.example/v1',
          api: 'openai-completions',
          models: [
            {
              id: 'deepseek-v4-pro',
              name: 'deepseek-v4-pro',
              reasoning: true,
              input: ['text', 'image'],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 1_000_000,
              maxTokens: 32_768,
            },
          ],
        },
      },
    })
    expect(JSON.stringify(modelsJson)).not.toContain('secret')
  })

  it.each([
    {
      provider: 'anthropic',
      providerEnv: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'https://a.example' },
      expectedApi: 'anthropic-messages',
    },
    {
      provider: 'openai',
      providerEnv: { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://o.example/v1' },
      expectedApi: 'openai-completions',
    },
  ])(
    'writes $provider models.json with $expectedApi api',
    async ({ provider, providerEnv, expectedApi }) => {
      const cfg = config({ provider, modelId: 'test-model', providerEnv })
      await createPiWorkerSession(cfg)
      const modelsJson = JSON.parse(readFileSync(join(cfg.piAgentDir!, 'models.json'), 'utf8'))
      expect(modelsJson.providers[provider].api).toBe(expectedApi)
      expect(modelsJson.providers[provider].baseUrl).toBe(
        providerEnv[`${provider.toUpperCase()}_BASE_URL`],
      )
    },
  )

  it('writes the image-read-guard extension for no-vision models only', async () => {
    const cfg = config({ modelId: 'deepseek-v4-pro' })
    await createPiWorkerSession(cfg)
    const guardPath = join(cfg.piAgentDir!, 'beecodeai-image-read-guard.mjs')
    const guardSource = readFileSync(guardPath, 'utf8')
    expect(guardSource).toContain("pi.on('tool_call'")
    expect(guardSource).toContain('does not support visual understanding')
    const args = mocks.rpcOptions?.args as string[]
    expect(args[args.indexOf('--extension') + 1]).toBe(guardPath)

    const visionCfg = config({
      sessionId: 335154,
      provider: 'anthropic',
      modelId: 'claude-opus-4-8',
      providerEnv: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'https://a.example' },
    })
    await createPiWorkerSession(visionCfg)
    const visionArgs = mocks.rpcOptions?.args as string[]
    expect(visionArgs).not.toContain('--extension')
    expect(() =>
      readFileSync(join(visionCfg.piAgentDir!, 'beecodeai-image-read-guard.mjs'), 'utf8'),
    ).toThrow()
  })

  it('verifies the rpc handshake echoes the bound session id', async () => {
    mocks.rpcEchoSessionId = '0198aaaa-0000-7000-8000-000000000009'
    await expect(createPiWorkerSession(config())).rejects.toThrow('session mismatch')
    expect(mocks.rpcClose).toHaveBeenCalled()
  })

  it('keeps provider material problems fatal', async () => {
    await expect(
      createPiWorkerSession(config({ providerEnv: { DEEPSEEK_API_KEY: 'k' } })),
    ).rejects.toThrow('Pi provider material is incomplete')
    expect(mocks.rpcInstances).toHaveLength(0)
  })

  it('fails fast when pi is not installed', async () => {
    mocks.resolveExternalProduct.mockResolvedValue(undefined)
    await expect(createPiWorkerSession(config())).rejects.toThrow(
      'Pi is unavailable: pi is not installed',
    )
    expect(mocks.rpcInstances).toHaveLength(0)
  })

  describe('resume', () => {
    it('resumes by locating the persisted JSONL and passing --session', async () => {
      const cfg = config({ runtimeSessionId: '0198dead-0000-7000-8000-000000000001' })
      const sessionFile = writePiSessionFile(cfg.piAgentDir!, cfg.runtimeSessionId!)
      mocks.rpcEchoSessionId = cfg.runtimeSessionId

      const session = await createPiWorkerSession(cfg)

      const args = mocks.rpcOptions?.args as string[]
      expect(args).toContain('--session')
      expect(args[args.indexOf('--session') + 1]).toBe(sessionFile)
      expect(args).not.toContain('--session-id')
      expect(session.runtimeSessionId).toBe(cfg.runtimeSessionId)
      await session.close()
    })

    it('returns resume-invalid when the persisted session file is gone', async () => {
      const error = await createPiWorkerSession(
        config({ runtimeSessionId: '0198dead-0000-7000-8000-000000000002' }),
      ).catch((cause: unknown) => cause)

      expect(error).toBeInstanceOf(PiResumeInvalidError)
      expect((error as PiResumeInvalidError).reason).toBe('not_found')
      expect(mocks.rpcInstances).toHaveLength(0)
    })

    it('classifies handshake failures on resumed sessions as resume-invalid', async () => {
      const cfg = config({ runtimeSessionId: '0198dead-0000-7000-8000-000000000003' })
      writePiSessionFile(cfg.piAgentDir!, cfg.runtimeSessionId!)
      mocks.rpcRequestOverride = true
      mocks.rpcRequest.mockRejectedValue(
        new Error('pi rpc command get_state failed: Session file is not a valid pi session'),
      )

      const error = await createPiWorkerSession(cfg).catch((cause: unknown) => cause)
      expect(error).toBeInstanceOf(PiResumeInvalidError)
      expect((error as PiResumeInvalidError).reason).toBe('corrupt')
    })
  })
})

describe('Pi Worker resume failure classification', () => {
  it.each([
    ["No session found matching 'missing'", 'not_found'],
    ['Session file is not a valid pi session: broken.jsonl', 'corrupt'],
    ['Unexpected token at line 1', 'corrupt'],
    ['Unsupported session schema version 99', 'incompatible'],
  ] as const)('classifies %s as %s', (message, expected) => {
    expect(classifyPiResumeFailure(new Error(message))).toBe(expected)
  })

  it.each([
    '401 unauthorized API key',
    'provider model not found',
    'connect ECONNREFUSED api.example.com',
    'socket timed out',
    'unknown startup failure',
  ])('keeps non-session failure fatal: %s', (message) => {
    expect(classifyPiResumeFailure(new Error(message))).toBeUndefined()
  })
})
