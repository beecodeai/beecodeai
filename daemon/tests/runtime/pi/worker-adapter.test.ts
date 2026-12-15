import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedWorkerConfig } from '../../../src/runtime/worker/worker-protocol'

const mocks = vi.hoisted(() => {
  return {
    resolveSessionStartupProduct: vi.fn(),
    resolveNodeScriptEntry: vi.fn(),
    rpcOptions: undefined as Record<string, unknown> | undefined,
    rpcRequest: vi.fn(),
    rpcClose: vi.fn(async () => undefined),
    rpcInstances: [] as Array<{ options: Record<string, unknown> }>,
    rpcEchoSessionId: undefined as string | undefined,
    rpcRequestOverride: false,
  }
})

vi.mock('../../../src/runtime/external-product', () => ({
  resolveSessionStartupProduct: mocks.resolveSessionStartupProduct,
  resolveNodeScriptEntry: mocks.resolveNodeScriptEntry,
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
let previousDataDir: string | undefined

function config(overrides: Partial<ResolvedWorkerConfig> = {}): ResolvedWorkerConfig {
  const merged = {
    sessionId: 335153,
    taskId: 1013,
    agentId: 603396,
    workdir: '/work',
    messageStorePath: '/messages/s1.sqlite',
    provider: 'deepseek',
    modelId: 'deepseek-v4-pro',
    modelApi: 'openai.chat',
    providerEnv: {
      DEEPSEEK_API_KEY: 'secret',
      DEEPSEEK_BASE_URL: 'https://provider.example/v1',
    },
    runtimeEnv: { PATH: '/daemon/bin:/usr/bin' },
    ...overrides,
  }
  return {
    ...merged,
    piAgentDir: join(tempRoot, `pi-agent-${merged.sessionId}`),
    piSessionsRoot: join(tempRoot, 'session-stores', String(merged.taskId), 'pi'),
  }
}

function writePiSessionFile(piSessionsRoot: string, runtimeSessionId: string): string {
  const dir = join(piSessionsRoot, runtimeSessionId)
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `2026-09-01T00-00-00-000Z_${runtimeSessionId}.jsonl`)
  writeFileSync(path, `${JSON.stringify({ id: runtimeSessionId, cwd: '/work' })}\n{}\n`)
  return path
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'pi-adapter-test-'))
  previousDataDir = process.env.BEECODEAI_DIR
  process.env.BEECODEAI_DIR = tempRoot
  vi.clearAllMocks()
  mocks.rpcInstances.length = 0
  mocks.rpcOptions = undefined
  mocks.rpcEchoSessionId = undefined
  mocks.rpcRequestOverride = false
  mocks.rpcClose.mockClear()
  mocks.resolveSessionStartupProduct.mockImplementation(async (command: string) => {
    if (command === 'node') return { executable: '/usr/local/bin/node', version: '24.21.0' }
    return { executable: '/usr/local/bin/pi', version: '0.84.4' }
  })
  mocks.resolveNodeScriptEntry.mockReturnValue(undefined)
})

afterEach(() => {
  if (previousDataDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDataDir
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('Pi Worker adapter', () => {
  it('spawns the external pi CLI in rpc mode with an isolated agent dir', async () => {
    const cfg = config({ systemPromptFile: '/var/lib/beecodeai/runtime/system-prompt.md' })
    const session = await createPiWorkerSession(cfg)

    expect(session.runtimeSessionId).toEqual(expect.any(String))
    expect(mocks.resolveSessionStartupProduct).toHaveBeenCalledWith('pi')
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
    const appendSystemPromptIndex = args.indexOf('--append-system-prompt')
    expect(args[appendSystemPromptIndex + 1]).toBe('/var/lib/beecodeai/runtime/system-prompt.md')
    const sessionIdIndex = args.indexOf('--session-id')
    expect(sessionIdIndex).toBeGreaterThan(0)
    expect(args[sessionIdIndex + 1]).toBe(session.runtimeSessionId)
    expect(mocks.rpcOptions?.env).toEqual({
      PATH: '/daemon/bin:/usr/bin',
      DEEPSEEK_API_KEY: 'secret',
      DEEPSEEK_BASE_URL: 'https://provider.example/v1',
      PI_CODING_AGENT_DIR: cfg.piAgentDir,
      PI_CODING_AGENT_SESSION_DIR: join(cfg.piSessionsRoot!, session.runtimeSessionId),
    })
    await session.close()
  })

  it('uses the product session store in builtin mode without overriding the agent dir', async () => {
    const cfg = config({ provider: undefined, modelId: undefined, providerEnv: undefined })
    const session = await createPiWorkerSession(cfg)

    const args = mocks.rpcOptions?.args as string[]
    expect(args).not.toContain('--session-dir')
    expect(args).not.toContain('--provider')
    expect(mocks.rpcOptions?.env).toEqual({
      PATH: '/daemon/bin:/usr/bin',
      PI_CODING_AGENT_SESSION_DIR: join(cfg.piSessionsRoot!, session.runtimeSessionId),
    })
    await session.close()
  })

  it('gives only the first get_state a cold-start budget of 15 seconds', async () => {
    const session = await createPiWorkerSession(config())
    expect(mocks.rpcRequest).toHaveBeenCalledWith({ type: 'get_state' }, 15_000)
    await session.close()
  })

  describe('codemode', () => {
    function usePiVersion(version: string) {
      mocks.resolveSessionStartupProduct.mockImplementation(async (command: string) => {
        if (command === 'node') return { executable: '/usr/local/bin/node', version: '24.21.0' }
        return { executable: '/usr/local/bin/pi', version }
      })
    }

    it('loads the builtin codemode extension and adds the tool', async () => {
      usePiVersion('1.5.1')
      const session = await createPiWorkerSession(config({ piCodemode: true }))
      const args = mocks.rpcOptions?.args as string[]
      expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 2)).toEqual([
        '--tools',
        '+codemode',
      ])
      expect(args.slice(args.indexOf('--extension'), args.indexOf('--extension') + 2)).toEqual([
        '--extension',
        'builtin:codemode',
      ])
      await session.close()
    })

    it('leaves the default tool selection untouched without the switch', async () => {
      usePiVersion('1.5.1')
      const session = await createPiWorkerSession(config())
      const args = mocks.rpcOptions?.args as string[]
      expect(args).not.toContain('--tools')
      expect(args).not.toContain('builtin:codemode')
      await session.close()
    })

    it('fails before spawning when the installed pi predates +name', async () => {
      usePiVersion('1.0.4')
      await expect(createPiWorkerSession(config({ piCodemode: true }))).rejects.toThrow(
        '代码模式需要 Pi 1.1.0 或更高版本；当前版本 1.0.4，请升级 Pi 后重试',
      )
      expect(mocks.rpcInstances).toHaveLength(0)
    })

    it('fails closed when the version cannot be parsed', async () => {
      usePiVersion('dev-build')
      await expect(createPiWorkerSession(config({ piCodemode: true }))).rejects.toThrow(
        '当前版本 dev-build',
      )
      expect(mocks.rpcInstances).toHaveLength(0)
    })
  })

  describe('bash background extension', () => {
    function usePiVersion(version: string) {
      mocks.resolveSessionStartupProduct.mockImplementation(async (command: string) => {
        if (command === 'node') return { executable: '/usr/local/bin/node', version: '24.21.0' }
        return { executable: '/usr/local/bin/pi', version }
      })
    }

    it('materializes and loads the extension when pi supports it', async () => {
      usePiVersion('1.5.1')
      const session = await createPiWorkerSession(config())

      const args = mocks.rpcOptions?.args as string[]
      const extensions = args.flatMap((arg, index) =>
        arg === '--extension' ? [args[index + 1]] : [],
      )
      expect(extensions).toEqual([
        join(tempRoot, 'runtime', 'pi', 'bash-background', 'pi-bash-background.mjs'),
      ])
      expect(statSync(extensions[0]).isFile()).toBe(true)
      await session.close()
    })

    it('keeps the built-in bash when pi predates the extension', async () => {
      usePiVersion('1.5.0')
      const session = await createPiWorkerSession(config())

      const args = mocks.rpcOptions?.args as string[]
      expect(args).not.toContain('--extension')
      expect(existsSync(join(tempRoot, 'runtime', 'pi', 'bash-background'))).toBe(false)
      await session.close()
    })
  })

  describe('media extension', () => {
    function usePiVersion(version: string) {
      mocks.resolveSessionStartupProduct.mockImplementation(async (command: string) => {
        if (command === 'node') return { executable: '/usr/local/bin/node', version: '24.21.0' }
        return { executable: '/usr/local/bin/pi', version }
      })
    }

    function mimoConfig(overrides: Partial<ResolvedWorkerConfig> = {}): ResolvedWorkerConfig {
      return config({
        provider: 'openai',
        modelId: 'mimo-v2.6-pro',
        modelApi: 'openai.chat',
        originalBaseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
        providerEnv: {
          OPENAI_API_KEY: 'secret',
          OPENAI_BASE_URL: 'http://127.0.0.1:54321/v1',
        },
        ...overrides,
      })
    }

    function extensionsOf(): string[] {
      const args = mocks.rpcOptions?.args as string[]
      return args.flatMap((arg, index) => (arg === '--extension' ? [args[index + 1]] : []))
    }

    it('materializes and loads the media extension for official MiMo', async () => {
      usePiVersion('1.5.1')
      const session = await createPiWorkerSession(mimoConfig())

      expect(extensionsOf()).toEqual([
        join(tempRoot, 'runtime', 'pi', 'bash-background', 'pi-bash-background.mjs'),
        join(tempRoot, 'runtime', 'pi', 'media', 'pi-media.mjs'),
      ])
      expect(statSync(join(tempRoot, 'runtime', 'pi', 'media', 'pi-media.mjs')).isFile()).toBe(true)
      await session.close()
    })

    it('uses system prompts and loads the dedicated extension for Bailian Omni Chat', async () => {
      usePiVersion('1.10.0')
      const cfg = mimoConfig({
        modelId: 'qwen3.8-omni-flash',
        originalBaseUrl: 'https://workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      })
      const session = await createPiWorkerSession(cfg)
      expect(extensionsOf()).toContain(
        join(tempRoot, 'runtime', 'pi', 'media', 'pi-media-qwen.mjs'),
      )
      const models = JSON.parse(readFileSync(join(cfg.piAgentDir!, 'models.json'), 'utf8'))
      expect(models.providers.openai.models[0].compat).toEqual({ supportsDeveloperRole: false })
      await session.close()
    })

    it('loads the media extension for the tested Anthropic protocol', async () => {
      usePiVersion('1.5.1')
      const session = await createPiWorkerSession(
        mimoConfig({
          provider: 'anthropic',
          modelApi: 'anthropic.messages',
          providerEnv: {
            ANTHROPIC_API_KEY: 'secret',
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:54321/anthropic',
          },
        }),
      )

      expect(extensionsOf()).toContain(join(tempRoot, 'runtime', 'pi', 'media', 'pi-media.mjs'))
      await session.close()
    })

    it('skips media outside the tested model and endpoint', async () => {
      usePiVersion('1.5.1')
      for (const overrides of [
        { modelId: 'mimo-v2.5-pro' },
        { originalBaseUrl: 'https://api.example.com/v1' },
        { modelApi: 'openai.responses' as const },
      ]) {
        const session = await createPiWorkerSession(mimoConfig(overrides))
        expect(extensionsOf()).toEqual([
          join(tempRoot, 'runtime', 'pi', 'bash-background', 'pi-bash-background.mjs'),
        ])
        await session.close()
      }
    })

    it('skips the media extension when pi predates it', async () => {
      usePiVersion('1.5.0')
      const session = await createPiWorkerSession(mimoConfig())

      expect(extensionsOf()).toEqual([])
      expect(existsSync(join(tempRoot, 'runtime', 'pi', 'media'))).toBe(false)
      await session.close()
    })
  })

  it('launches the resolved Node script entry through the engine node', async () => {
    mocks.resolveNodeScriptEntry.mockReturnValue(
      '/home/user/.local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    )

    const session = await createPiWorkerSession(config())

    expect(mocks.rpcOptions).toMatchObject({ executable: '/usr/local/bin/node' })
    const args = mocks.rpcOptions?.args as string[]
    expect(args[0]).toBe(
      '/home/user/.local/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js',
    )
    expect(args[1]).toBe('--mode')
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
              maxTokens: 32_768,
            },
          ],
        },
      },
    })
    expect(JSON.stringify(modelsJson)).not.toContain('secret')
    expect(modelsJson.providers.deepseek.models[0]).not.toHaveProperty('contextWindow')
  })

  it('writes the declared context window without touching the output limit', async () => {
    const cfg = config({ contextWindow: 700_000 })
    await createPiWorkerSession(cfg)
    const modelsJson = JSON.parse(readFileSync(join(cfg.piAgentDir!, 'models.json'), 'utf8'))
    expect(modelsJson.providers.deepseek.models[0].contextWindow).toBe(700_000)
    expect(modelsJson.providers.deepseek.models[0].maxTokens).toBe(32_768)
  })

  describe('context compaction', () => {
    it('writes compaction.reserveTokens from the window and percent, merging existing settings', async () => {
      const cfg = config({ contextWindow: 128_000, contextCompactionPercent: 80 })
      mkdirSync(cfg.piAgentDir!, { recursive: true })
      writeFileSync(
        join(cfg.piAgentDir!, 'settings.json'),
        JSON.stringify({
          theme: 'dark',
          compaction: { enabled: false, keepRecentTokens: 5_000 },
        }),
      )

      const session = await createPiWorkerSession(cfg)

      const settingsPath = join(cfg.piAgentDir!, 'settings.json')
      expect(JSON.parse(readFileSync(settingsPath, 'utf8'))).toEqual({
        theme: 'dark',
        compaction: { enabled: false, keepRecentTokens: 5_000, reserveTokens: 25_600 },
      })
      if (process.platform !== 'win32') {
        expect(statSync(settingsPath).mode & 0o777).toBe(0o600)
      }
      await session.close()
    })

    it.each([
      [200_000, 70, 60_000],
      [123_457, 70, 37_038],
      [1_000, 30, 700],
    ])('writes reserveTokens for window=%i percent=%i', async (window, percent, expected) => {
      const cfg = config({ contextWindow: window, contextCompactionPercent: percent })
      const session = await createPiWorkerSession(cfg)
      const settings = JSON.parse(readFileSync(join(cfg.piAgentDir!, 'settings.json'), 'utf8'))
      expect(settings.compaction.reserveTokens).toBe(expected)
      await session.close()
    })

    it('does not write compaction settings without a window or percent', async () => {
      const withoutWindow = config({ contextCompactionPercent: 80 })
      const first = await createPiWorkerSession(withoutWindow)
      expect(existsSync(join(withoutWindow.piAgentDir!, 'settings.json'))).toBe(false)
      await first.close()

      const withoutPercent = config({ contextWindow: 128_000 })
      const second = await createPiWorkerSession(withoutPercent)
      expect(existsSync(join(withoutPercent.piAgentDir!, 'settings.json'))).toBe(false)
      await second.close()
    })
  })

  describe('reasoning effort', () => {
    it('passes --thinking in provider mode when an effort is configured', async () => {
      const session = await createPiWorkerSession(config({ reasoningEffort: 'high' }))
      const args = mocks.rpcOptions?.args as string[]
      expect(args[args.indexOf('--thinking') + 1]).toBe('high')
      await session.close()
    })

    it('omits --thinking when no effort is configured', async () => {
      const session = await createPiWorkerSession(config())
      const args = mocks.rpcOptions?.args as string[]
      expect(args).not.toContain('--thinking')
      await session.close()
    })

    it('does not pass --thinking in builtin mode', async () => {
      const session = await createPiWorkerSession(
        config({ provider: undefined, modelId: undefined, reasoningEffort: 'high' }),
      )
      const args = mocks.rpcOptions?.args as string[]
      expect(args).not.toContain('--thinking')
      await session.close()
    })
  })

  it.each([
    {
      provider: 'anthropic',
      modelApi: 'anthropic.messages' as const,
      providerEnv: { ANTHROPIC_API_KEY: 'k', ANTHROPIC_BASE_URL: 'https://a.example' },
      expectedApi: 'anthropic-messages',
    },
    {
      provider: 'openai',
      modelApi: 'openai.chat' as const,
      providerEnv: { OPENAI_API_KEY: 'k', OPENAI_BASE_URL: 'https://o.example/v1' },
      expectedApi: 'openai-completions',
    },
  ])(
    'writes $provider models.json with $expectedApi api',
    async ({ provider, modelApi, providerEnv, expectedApi }) => {
      const cfg = config({ provider, modelApi, modelId: 'test-model', providerEnv })
      await createPiWorkerSession(cfg)
      const modelsJson = JSON.parse(readFileSync(join(cfg.piAgentDir!, 'models.json'), 'utf8'))
      expect(modelsJson.providers[provider].api).toBe(expectedApi)
      expect(modelsJson.providers[provider].baseUrl).toBe(
        providerEnv[`${provider.toUpperCase()}_BASE_URL`],
      )
    },
  )

  it('writes anthropic-messages for DeepSeek when the session uses the Anthropic protocol', async () => {
    const cfg = config({
      provider: 'deepseek',
      modelId: 'deepseek-flash',
      modelApi: 'anthropic.messages',
      providerEnv: {
        DEEPSEEK_API_KEY: 'secret',
        DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
      },
    })
    await createPiWorkerSession(cfg)
    const modelsJson = JSON.parse(readFileSync(join(cfg.piAgentDir!, 'models.json'), 'utf8'))
    expect(modelsJson.providers.deepseek.api).toBe('anthropic-messages')
    expect(modelsJson.providers.deepseek.baseUrl).toBe('https://api.deepseek.com/anthropic')
  })

  it('does not inject model-name image-read guards', async () => {
    await createPiWorkerSession(config({ modelId: 'deepseek-v4-pro' }))
    const args = mocks.rpcOptions?.args as string[]
    expect(args).not.toContain('--extension')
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
    mocks.resolveSessionStartupProduct.mockResolvedValue(undefined)
    await expect(createPiWorkerSession(config())).rejects.toThrow(
      'Pi is unavailable: pi is not installed',
    )
    expect(mocks.rpcInstances).toHaveLength(0)
  })

  describe('resume', () => {
    it('resumes by locating the persisted JSONL and passing --session', async () => {
      const cfg = config({ runtimeSessionId: '0198dead-0000-7000-8000-000000000001' })
      const sessionFile = writePiSessionFile(cfg.piSessionsRoot!, cfg.runtimeSessionId!)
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
      writePiSessionFile(cfg.piSessionsRoot!, cfg.runtimeSessionId!)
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
