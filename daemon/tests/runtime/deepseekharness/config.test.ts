import { readFile, rm, stat } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { usesToolRegistryPlugins } from '../../../src/runtime/deepseekharness/compatibility'
import {
  buildDeepSeekHarnessPatch,
  isOfficialDeepSeekMessagesBaseURL,
  materializeDeepSeekHarnessLaunch,
  resolveDeepSeekHarnessProvider,
  resolveDeepSeekHarnessProviderId,
  resolveRecommendedModelApi,
  usesToolExecutorPlugins,
} from '../../../src/runtime/deepseekharness/config'

// 物化会解析本机已装的 dsh 版本来决定 tools 挂载形态；测试里固定住，避免依赖机器环境。
const dshVersion = vi.hoisted(() => ({ current: '0.2.1-rc.5' as string | undefined }))

vi.mock('../../../src/runtime/deepseekharness/version', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../src/runtime/deepseekharness/version')>()
  return { ...actual, getDeepSeekHarnessVersion: async () => dshVersion.current }
})

const PROMPT = 'file:///private/literal-system-prompt.mjs'
const APP = 'file:///private/beecodeai-dsh.mjs'

function build(overrides: Record<string, unknown> = {}): Array<Record<string, any>> {
  return buildDeepSeekHarnessPatch({
    pluginUrl: PROMPT,
    appPluginUrl: APP,
    systemPrompt: 'prompt',
    workdir: '/workspace',
    provider: { api: 'openai-responses', baseURL: 'https://provider.example/v1', model: 'model-a' },
    ...overrides,
  } as never) as Array<Record<string, any>>
}

function inserted(patch: Array<Record<string, any>>): Array<Record<string, any>> {
  return patch.flatMap((row) => row.insert ?? [])
}

describe('DeepSeek Harness launch config', () => {
  it.each([
    ['https://api.deepseek.com', false],
    ['https://api.deepseek.com/v1', false],
    ['https://api.deepseek.com/anthropic', true],
    ['https://api.deepseek.com/anthropic/', true],
    ['https://API.DEEPSEEK.COM/anthropic', true],
    ['https://api.deepseek.com:443/anthropic', true], // gitleaks:allow（URL 夹具，端口/路径片段不是密钥）
    ['https://api.deepseek.com:8443/anthropic', false], // gitleaks:allow（同上是 URL 夹具）
    ['https://api.deepseek.com.evil.io/anthropic', false],
    ['https://my-deepseek.com-proxy.io/anthropic', false],
    ['https://api.deepseek.com.cn/anthropic', false],
  ])('matches the official DeepSeek Messages base for %s', (baseURL, expected) => {
    expect(isOfficialDeepSeekMessagesBaseURL(baseURL)).toBe(expected)
  })

  it('does not treat a missing anthropic URL as official', () => {
    expect(isOfficialDeepSeekMessagesBaseURL(undefined)).toBe(false)
    expect(isOfficialDeepSeekMessagesBaseURL(null)).toBe(false)
    expect(isOfficialDeepSeekMessagesBaseURL('')).toBe(false)
  })

  it('recommends Anthropic Messages only for official DeepSeek on a supporting runtime', () => {
    expect(
      resolveRecommendedModelApi(['anthropic.messages'], 'https://api.deepseek.com/anthropic'),
    ).toBe('anthropic.messages')
    expect(
      resolveRecommendedModelApi(['anthropic.messages'], 'https://example.example/v1'),
    ).toBeNull()
    expect(resolveRecommendedModelApi(['anthropic.messages'], null)).toBeNull()
    expect(
      resolveRecommendedModelApi(['openai.chat'], 'https://api.deepseek.com/anthropic'),
    ).toBeNull()
  })

  it.each([
    [
      'anthropic.messages',
      'anthropic-messages',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_MODEL',
    ],
    ['openai.chat', 'openai-completions', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL'],
    ['openai.responses', 'openai-responses', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL'],
  ] as const)('maps %s to the exact DSH API', (modelApi, api, keyName, urlName, modelName) => {
    const provider = resolveDeepSeekHarnessProvider(modelApi, {
      [keyName]: 'secret-canary',
      [urlName]: 'https://provider.example/v1',
      [modelName]: 'model-a[1m]',
    })

    expect(provider).toEqual({
      api,
      apiKey: 'secret-canary',
      baseURL: 'https://provider.example/v1',
      model: 'model-a',
      contextWindow: 1_000_000,
    })
  })

  it('omits contextWindow when the model has no suffix', () => {
    expect(
      resolveDeepSeekHarnessProvider('openai.chat', {
        OPENAI_API_KEY: 'key',
        OPENAI_BASE_URL: 'https://provider.example/v1',
        OPENAI_MODEL: 'model-a',
      }),
    ).not.toHaveProperty('contextWindow')
  })

  it('routes on the selected protocol base, not the provider host', () => {
    // anthropic.messages selected: base is the provider's anthropic URL.
    expect(
      resolveDeepSeekHarnessProviderId({
        baseURL: 'https://api.deepseek.com/anthropic',
      }),
    ).toBe('deepseek-official')
    // Observation gateway rewrite must not change the decision.
    expect(
      resolveDeepSeekHarnessProviderId({
        baseURL: 'http://127.0.0.1:1234/token/anthropic',
        originalBaseURL: 'https://api.deepseek.com/anthropic',
      }),
    ).toBe('deepseek-official')
    // openai.chat selected: base is the provider's openai URL, so never official.
    expect(
      resolveDeepSeekHarnessProviderId({
        baseURL: 'https://api.deepseek.com/v1',
      }),
    ).toBe('beecodeai-runtime')
    expect(
      resolveDeepSeekHarnessProviderId({
        baseURL: 'https://provider.example/v1',
      }),
    ).toBe('beecodeai-runtime')
  })

  it('disables the official ACP app rows and inserts our own app plugin', () => {
    const patch = build()
    const serialized = JSON.stringify(patch)

    expect(patch).toEqual(
      expect.arrayContaining([
        { id: 'acp-app-startup', disabled: true },
        { id: 'acp', disabled: true },
        { id: 'permission', disabled: true },
        { id: 'tools', config: { mode: 'ptc' } },
        {
          id: 'sandbox-policy',
          config: { mode: 'danger-full-access', workspaceRoot: '/workspace' },
        },
        { id: 'approval', config: { policy: 'never' } },
      ]),
    )
    expect(patch.some((row) => row.id === 'acp' && row.config !== undefined)).toBe(false)
    expect(serialized).not.toContain('secret-canary')
    expect(serialized).toContain('DSH_BEECODEAI_API_KEY')
    const app = inserted(patch).find((row) => row.id === 'beecodeai-dsh')
    expect(app).toEqual({
      id: 'beecodeai-dsh',
      name: APP,
      config: { provider: 'beecodeai-runtime', model: 'model-a', cwd: '/workspace' },
    })
  })

  it('keeps the literal system prompt in our own plugin and never writes another plugin config key', () => {
    const patch = build({ systemPrompt: 'line one\nliteral={{EXAMPLE}} 中文 "quote"' })
    expect(patch.some((entry) => entry.id === 'system-prompt')).toBe(false)
    const serialized = JSON.stringify(patch)
    expect(serialized).not.toContain('personaPrefix')
    expect(serialized).not.toContain('personaSuffix')
    expect(serialized).not.toContain('"persona"')
    expect(inserted(patch)[0]).toEqual({
      id: 'beecodeai-literal-system-prompt',
      name: PROMPT,
      config: { text: 'line one\nliteral={{EXAMPLE}} 中文 "quote"' },
    })
  })

  it('uses the configured compaction threshold and defaults to 60', () => {
    expect(
      build({ contextCompactionPercent: 40 }).find((row) => row.id === 'compaction-basic')?.config,
    ).toEqual({ thresholdRatio: 0.4 })
    expect(
      build({ contextCompactionPercent: null }).find((row) => row.id === 'compaction-basic')
        ?.config,
    ).toEqual({ thresholdRatio: 0.6 })
  })

  it('defaults to ptc mode', () => {
    const patch = build()
    expect(patch.find((row) => row.id === 'tools')?.config).toEqual({ mode: 'ptc' })
    const names = inserted(patch).map((entry) => entry.name)
    expect(names).toEqual([PROMPT, APP])
  })

  it('selects ptc mode', () => {
    const patch = build({ toolsMode: 'ptc' })
    const names = inserted(patch).map((entry) => entry.name)
    expect(names).not.toContain('@deepseek-ai/dsh-code-runtime')
    expect(names).not.toContain('@deepseek-ai/dsh-code-runtime-worker-thread')
    expect(patch.find((row) => row.id === 'tools')?.config).toEqual({ mode: 'ptc' })
  })

  it('keeps tools.mode for dsh up to 0.2.1', () => {
    const patch = build({ dshVersion: '0.2.1-rc.5' })
    expect(patch.find((row) => row.id === 'tools')?.config).toEqual({ mode: 'ptc' })
    expect(patch.some((row) => row.id === 'tool-executor-ptc')).toBe(false)
  })

  it('mounts the PTC executor instead of tools.mode from dsh 0.2.2', () => {
    const patch = build({ dshVersion: '0.2.2-rc.1' })
    expect(patch.some((row) => row.id === 'tools')).toBe(false)
    expect(patch).toEqual(
      expect.arrayContaining([
        { id: 'tool-executor-native', disabled: true },
        { id: 'tool-executor-ptc', disabled: false },
      ]),
    )
  })

  it('leaves the default native executor alone from dsh 0.2.2 in native mode', () => {
    const patch = build({ dshVersion: '0.2.2-rc.1', toolsMode: 'native' })
    expect(patch.some((row) => row.id === 'tools')).toBe(false)
    expect(patch.some((row) => row.id === 'tool-executor-native')).toBe(false)
    expect(patch.some((row) => row.id === 'tool-executor-ptc')).toBe(false)
  })

  it('mounts the PTC registry instead of the executor from dsh 0.2.3-alpha.3', () => {
    for (const version of ['0.2.3-alpha.3', '0.3.0-rc.1', '0.3.0', '1.0.0']) {
      const patch = build({ dshVersion: version })
      expect(patch.some((row) => row.id === 'tools')).toBe(false)
      expect(patch).toEqual(
        expect.arrayContaining([
          { id: 'tool-registry-native', disabled: true },
          { id: 'tool-registry-ptc', disabled: false },
        ]),
      )
      // 旧 id 在新版 base profile 里不存在，下发会被静默忽略——PTC 静默失效。
      expect(patch.some((row) => row.id === 'tool-executor-ptc')).toBe(false)
    }
  })

  it('leaves the default native registry alone from dsh 0.2.3-alpha.3 in native mode', () => {
    const patch = build({ dshVersion: '0.3.0-rc.1', toolsMode: 'native' })
    expect(patch.some((row) => row.id === 'tools')).toBe(false)
    expect(patch.some((row) => row.id === 'tool-registry-native')).toBe(false)
    expect(patch.some((row) => row.id === 'tool-registry-ptc')).toBe(false)
  })

  it.each([
    ['0.2.0-rc.2', false],
    ['0.2.1-rc.5', false],
    ['0.2.2-alpha.3', true],
    ['0.2.2-rc.1', true],
    ['0.2.2', true],
    ['0.2.3-alpha.1', true],
    ['0.2.3-alpha.2', true],
    ['0.2.3-alpha.3', false],
    ['0.3.0', false],
    [undefined, false],
  ])('detects the executor-plugin era for %s', (version, expected) => {
    expect(usesToolExecutorPlugins(version as string | undefined)).toBe(expected)
  })

  it.each([
    ['0.2.2-rc.5', false],
    ['0.2.3-alpha.2', false],
    ['0.2.3-alpha.3', true],
    ['0.2.3', true],
    ['0.3.0-rc.1', true],
    [undefined, false],
  ])('detects the registry-plugin era for %s', (version, expected) => {
    expect(usesToolRegistryPlugins(version as string | undefined)).toBe(expected)
  })

  it('selects the official DeepSeek adapter when the base is the official Messages endpoint', () => {
    const patch = build({
      provider: {
        api: 'anthropic-messages',
        baseURL: 'https://api.deepseek.com/anthropic',
        model: 'deepseek-flash',
        contextWindow: 1_000_000,
      },
    })
    const llm = patch.find((row) => row.id === 'llm-deepseek')
    expect(llm?.config.apiKeyEnv).toBe('DSH_BEECODEAI_API_KEY')
    expect(llm?.config.defaultContextWindow).toBe(1_000_000)
    expect(llm?.config.models[0].inputModalities).toEqual(['text', 'image'])
    expect(patch.find((row) => row.id === 'compaction-basic')?.config).toEqual({
      thresholdRatio: 0.6,
    })
    expect(inserted(patch).find((row) => row.id === 'beecodeai-dsh')?.config.provider).toBe(
      'deepseek-official',
    )
  })

  it('falls back to pi-ai for every non-official base, including openai.chat on DeepSeek', () => {
    for (const provider of [
      { api: 'openai-completions' as const, baseURL: 'https://api.deepseek.com/v1' },
      { api: 'openai-responses' as const, baseURL: 'https://api.deepseek.com/v1' },
      { api: 'openai-completions' as const, baseURL: 'https://provider.example/v1' },
    ]) {
      const patch = build({ provider: { ...provider, model: 'model-a' } })
      expect(patch.find((row) => row.id === 'llm-pi-ai')).toBeTruthy()
      const route = patch.find((row) => row.id === 'llm-pi-ai')?.config.providers[
        'beecodeai-runtime'
      ]
      expect(route.defaultContextWindow).toBe(262_144)
      expect(route.defaultInput).toEqual(['text', 'image'])
      expect(route.models[0].inputModalities).toEqual(['text', 'image'])
      expect(inserted(patch).find((row) => row.id === 'beecodeai-dsh')?.config.provider).toBe(
        'beecodeai-runtime',
      )
    }
  })

  it('preserves the configured context window for every model', () => {
    const patch = build({
      provider: {
        api: 'anthropic-messages',
        baseURL: 'https://api.deepseek.com/anthropic',
        model: 'deepseek-v4-flash',
        contextWindow: 128_000,
      },
    })
    expect(patch.find((row) => row.id === 'llm-deepseek')?.config.models).toEqual([
      { id: 'deepseek-v4-flash', contextWindow: 128_000, inputModalities: ['text', 'image'] },
    ])
  })

  it('materializes the app plugin and keeps the API key out of every private file', async () => {
    vi.stubEnv('BEECODEAI_DIR', `/tmp/beecodeai-dsh-config-${process.pid}-${Date.now()}`)
    const prompt = `${'x'.repeat(33_000)}\n{{EXAMPLE}} 中文 "quote"`
    const launch = await materializeDeepSeekHarnessLaunch({
      taskId: 43174,
      sessionId: 9001,
      workerInstanceId: 'worker-a',
      workdir: '/workspace',
      systemPrompt: prompt,
      providerEnv: {
        OPENAI_API_KEY: 'secret-canary',
        OPENAI_BASE_URL: 'https://provider.example/v1',
        OPENAI_MODEL: 'model-a[1m]',
      },
      modelApi: 'openai.responses',
    })

    const patchText = await readFile(launch.patchPath, 'utf8')
    const patch = JSON.parse(patchText) as Array<Record<string, any>>
    const promptPath = `${launch.directory}/literal-system-prompt.mjs`
    const appPath = `${launch.directory}/beecodeai-dsh.mjs`
    expect(patchText).not.toContain('secret-canary')
    expect(JSON.stringify(patch)).toContain(JSON.stringify(prompt).slice(1, -1))
    const promptSource = await readFile(promptPath, 'utf8')
    expect(promptSource).toContain("ctx.systemPrompt.variable('beecodeai_system_prompt'")
    const appSource = await readFile(appPath, 'utf8')
    expect(appSource).toContain("export const name = 'beecodeai-dsh'")
    expect(appSource).toContain("'session/prompt'")
    expect(appSource).toContain('input.consumed')
    expect((await stat(launch.directory)).mode & 0o777).toBe(0o700)
    expect((await stat(launch.patchPath)).mode & 0o777).toBe(0o600)
    expect((await stat(promptPath)).mode & 0o777).toBe(0o600)
    expect((await stat(appPath)).mode & 0o777).toBe(0o600)
    // acp-app-startup / acp / permission / tools / sandbox-policy / approval / llm-* / insert / compaction-basic
    expect(patch).toHaveLength(9)
    await rm(launch.directory, { recursive: true, force: true })
  })

  it('materializes ptc mode', async () => {
    vi.stubEnv('BEECODEAI_DIR', `/tmp/beecodeai-dsh-ptc-${process.pid}-${Date.now()}`)
    const launch = await materializeDeepSeekHarnessLaunch({
      taskId: 43437,
      sessionId: 9003,
      workerInstanceId: 'worker-ptc',
      workdir: '/workspace',
      systemPrompt: 'prompt',
      providerEnv: {
        OPENAI_API_KEY: 'secret-canary',
        OPENAI_BASE_URL: 'https://provider.example/v1',
        OPENAI_MODEL: 'model-a',
      },
      modelApi: 'openai.responses',
      toolsMode: 'ptc',
    })
    const patch = JSON.parse(await readFile(launch.patchPath, 'utf8')) as Array<Record<string, any>>
    expect(patch.find((row) => row.id === 'tools')?.config).toEqual({ mode: 'ptc' })
    const names = inserted(patch).map((row) => row.name)
    expect(names).not.toContain('@deepseek-ai/dsh-code-runtime-worker-thread')
    await rm(launch.directory, { recursive: true, force: true })
  })

  it('materializes the PTC executor instead of tools.mode on 0.2.2', async () => {
    vi.stubEnv('BEECODEAI_DIR', `/tmp/beecodeai-dsh-ptc-022-${process.pid}-${Date.now()}`)
    dshVersion.current = '0.2.2-rc.1'
    try {
      const launch = await materializeDeepSeekHarnessLaunch({
        taskId: 44730,
        sessionId: 9004,
        workerInstanceId: 'worker-ptc-022',
        workdir: '/workspace',
        systemPrompt: 'prompt',
        providerEnv: {
          OPENAI_API_KEY: 'secret-canary',
          OPENAI_BASE_URL: 'https://provider.example/v1',
          OPENAI_MODEL: 'model-a',
        },
        modelApi: 'openai.responses',
        toolsMode: 'ptc',
      })
      const patch = JSON.parse(await readFile(launch.patchPath, 'utf8')) as Array<
        Record<string, any>
      >
      expect(patch.some((row) => row.id === 'tools')).toBe(false)
      expect(patch).toEqual(
        expect.arrayContaining([
          { id: 'tool-executor-native', disabled: true },
          { id: 'tool-executor-ptc', disabled: false },
        ]),
      )
      await rm(launch.directory, { recursive: true, force: true })
    } finally {
      dshVersion.current = '0.2.1-rc.5'
    }
  })

  it('materializes the PTC registry instead of tools.mode on 0.3.0', async () => {
    vi.stubEnv('BEECODEAI_DIR', `/tmp/beecodeai-dsh-ptc-030-${process.pid}-${Date.now()}`)
    dshVersion.current = '0.3.0-rc.1'
    try {
      const launch = await materializeDeepSeekHarnessLaunch({
        taskId: 45793,
        sessionId: 9005,
        workerInstanceId: 'worker-ptc-030',
        workdir: '/workspace',
        systemPrompt: 'prompt',
        providerEnv: {
          OPENAI_API_KEY: 'secret-canary',
          OPENAI_BASE_URL: 'https://provider.example/v1',
          OPENAI_MODEL: 'model-a',
        },
        modelApi: 'openai.responses',
        toolsMode: 'ptc',
      })
      const patch = JSON.parse(await readFile(launch.patchPath, 'utf8')) as Array<
        Record<string, any>
      >
      expect(patch.some((row) => row.id === 'tools')).toBe(false)
      expect(patch).toEqual(
        expect.arrayContaining([
          { id: 'tool-registry-native', disabled: true },
          { id: 'tool-registry-ptc', disabled: false },
        ]),
      )
      await rm(launch.directory, { recursive: true, force: true })
    } finally {
      dshVersion.current = '0.2.1-rc.5'
    }
  })
})

describe('DeepSeek Harness reasoning effort', () => {
  const officialProvider = {
    api: 'anthropic-messages' as const,
    baseURL: 'https://api.deepseek.com/anthropic',
    model: 'deepseek-v4-flash',
  }
  const piAiProvider = {
    api: 'openai-completions' as const,
    baseURL: 'https://provider.example/v1',
    model: 'model-a',
  }

  function effort(provider: typeof officialProvider, value?: string) {
    return build({
      provider,
      ...(value === undefined ? {} : { reasoningEffort: value }),
    })
  }

  it.each(['low', 'high', 'max'])('passes %s to the official llm-deepseek adapter', (value) => {
    const llm = effort(officialProvider, value).find((row) => row.id === 'llm-deepseek')
    expect(llm?.config.reasoningEffort).toBe(value)
  })

  it('omits reasoningEffort on the official path when no effort is selected', () => {
    const llm = effort(officialProvider).find((row) => row.id === 'llm-deepseek')
    expect(llm?.config).not.toHaveProperty('reasoningEffort')
  })

  it.each(['low', 'high', 'max'])(
    'declares %s on the llm-pi-ai route with the matching wire spelling',
    (value) => {
      const route = effort(piAiProvider, value).find((row) => row.id === 'llm-pi-ai')?.config
        .providers['beecodeai-runtime']
      expect(route.reasoning).toBe(value)
      expect(route.models[0].reasoningEfforts).toEqual({ low: 'low', high: 'high', max: 'max' })
    },
  )

  it('leaves the llm-pi-ai route untouched when no effort is selected', () => {
    const route = effort(piAiProvider).find((row) => row.id === 'llm-pi-ai')?.config.providers[
      'beecodeai-runtime'
    ]
    expect(route).not.toHaveProperty('reasoning')
    expect(route.models[0]).not.toHaveProperty('reasoningEfforts')
  })

  it.each(['medium', 'off', 'minimal'])('rejects the unsupported effort %s', (value) => {
    expect(() => effort(officialProvider, value)).toThrow(
      'DeepSeek Harness reasoning effort 只能是 low、high、max',
    )
  })
})
