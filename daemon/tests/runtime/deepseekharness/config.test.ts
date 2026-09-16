import { readFile, rm, stat } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import {
  buildDeepSeekHarnessPatch,
  isOfficialDeepSeekBaseURL,
  materializeDeepSeekHarnessLaunch,
  resolveDeepSeekHarnessProvider,
} from '../../../src/runtime/deepseekharness/config'

describe('DeepSeek Harness launch config', () => {
  it.each([
    ['https://api.deepseek.com', true],
    ['https://api.deepseek.com/v1', true],
    ['https://api.deepseek.com.evil.io', false],
    ['https://my-deepseek.com-proxy.io', false],
    ['https://api.deepseek.com.cn', false],
  ])('uses strict DeepSeek hostname matching for %s', (baseURL, expected) => {
    expect(isOfficialDeepSeekBaseURL(baseURL)).toBe(expected)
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

  it('builds the required process overlay without the API key', () => {
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/literal-system-prompt.mjs',
      systemPrompt: 'line one\nliteral={{EXAMPLE}} 中文 "quote"',
      workdir: '/workspace',
      provider: {
        api: 'openai-responses',
        baseURL: 'https://provider.example/v1',
        model: 'model-a',
        contextWindow: 1_000_000,
      },
    })
    const serialized = JSON.stringify(patch)

    expect(serialized).not.toContain('secret-canary')
    expect(patch).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          insert: expect.arrayContaining([
            expect.objectContaining({
              id: 'beecodeai-literal-system-prompt',
              config: { text: 'line one\nliteral={{EXAMPLE}} 中文 "quote"' },
            }),
          ]),
        }),
        { id: 'tools', config: { mode: 'native' } },
        {
          id: 'sandbox-policy',
          config: { mode: 'danger-full-access', workspaceRoot: '/workspace' },
        },
        { id: 'approval', config: { policy: 'never' } },
        { id: 'permission', disabled: true },
      ]),
    )
    expect(serialized).toContain('DSH_BEECODEAI_API_KEY')
    expect(serialized).toContain('literal={{EXAMPLE}}')
  })

  it('delivers the deployment prompt through our own plugin and never through another plugin config key', () => {
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/literal-system-prompt.mjs',
      systemPrompt: 'prompt',
      workdir: '/workspace',
      provider: {
        api: 'openai-responses',
        baseURL: 'https://provider.example/v1',
        model: 'model-a',
      },
    }) as Array<Record<string, any>>

    // 不再覆盖 `system-prompt` 插件的 config：它的键跨版本改过名
    // （0.1.2-rc.1 的 persona → 0.1.3-alpha.2 起的 personaPrefix/personaSuffix），
    // 写它不认识的键不会报错、也不会被剥离，只是插件从不读它 ⇒ 规则静默丢失。
    expect(patch.some((entry) => entry.id === 'system-prompt')).toBe(false)
    const serialized = JSON.stringify(patch)
    expect(serialized).not.toContain('personaPrefix')
    expect(serialized).not.toContain('personaSuffix')
    expect(serialized).not.toContain('"persona"')

    const inserted = patch.flatMap((entry) => entry.insert ?? [])
    expect(inserted[0]).toEqual({
      id: 'beecodeai-literal-system-prompt',
      name: 'file:///private/literal-system-prompt.mjs',
      config: { text: 'prompt' },
    })
  })

  it('defaults to native and omits the worker-thread code runtime', () => {
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/literal-system-prompt.mjs',
      systemPrompt: 'prompt',
      workdir: '/workspace',
      provider: {
        api: 'openai-responses',
        baseURL: 'https://provider.example/v1',
        model: 'model-a',
      },
    }) as Array<Record<string, any>>
    const inserted = patch.flatMap((entry) => entry.insert ?? [])
    const names = inserted.map((entry: { name: string }) => entry.name)

    // native 不需要 composed `codeRuntime`，少一个 boot 依赖。
    expect(names).toEqual(['file:///private/literal-system-prompt.mjs'])
    expect(names).not.toContain('@deepseek-ai/dsh-code-runtime-worker-thread')
    expect(patch.find((entry) => entry.id === 'tools')?.config).toEqual({ mode: 'native' })
  })

  it('selects ptc through the worker-thread code runtime', () => {
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/literal-system-prompt.mjs',
      systemPrompt: 'prompt',
      workdir: '/workspace',
      provider: {
        api: 'openai-responses',
        baseURL: 'https://provider.example/v1',
        model: 'model-a',
      },
      toolsMode: 'ptc',
    }) as Array<Record<string, any>>
    const inserted = patch.flatMap((entry) => entry.insert ?? [])
    const names = inserted.map((entry: { name: string }) => entry.name)

    expect(names).toContain('@deepseek-ai/dsh-code-runtime-worker-thread')
    // worker-thread 自己 provision `codeRuntime`；两行都在会 boot 失败（service already registered）。
    expect(names).not.toContain('@deepseek-ai/dsh-code-runtime')
    expect(patch.find((entry) => entry.id === 'tools')?.config).toEqual({ mode: 'ptc' })
  })

  it('keeps native explicit selection free of the code runtime', () => {
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/prompt.mjs',
      systemPrompt: 'prompt',
      workdir: '/workspace',
      provider: {
        api: 'openai-responses',
        baseURL: 'https://provider.example/v1',
        model: 'model-a',
      },
      toolsMode: 'native',
    }) as Array<Record<string, any>>
    const names = patch.flatMap((entry) => entry.insert ?? []).map((entry) => entry.name)
    expect(names).toEqual(['file:///private/prompt.mjs'])
    expect(patch.find((entry) => entry.id === 'tools')?.config).toEqual({ mode: 'native' })
  })

  it('selects official DeepSeek adapter for openai.chat and declares image capability', () => {
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/literal-system-prompt.mjs',
      systemPrompt: 'prompt',
      workdir: '/workspace',
      provider: {
        api: 'openai-completions',
        baseURL: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash',
        contextWindow: 1_000_000,
      },
    }) as Array<Record<string, any>>
    const llm = patch.find((row) => row.id === 'llm-deepseek')
    expect(llm?.config.apiKeyEnv).toBe('DSH_BEECODEAI_API_KEY')
    expect(llm?.config.models[0].inputModalities).toEqual(['text', 'image'])
    expect(patch.find((row) => row.id === 'acp')?.config.provider).toBe('deepseek-official')
  })

  it('falls back to pi-ai for non-chat APIs or non-DeepSeek hosts', () => {
    for (const provider of [
      { api: 'openai-responses' as const, baseURL: 'https://api.deepseek.com/v1' },
      { api: 'openai-completions' as const, baseURL: 'https://provider.example/v1' },
    ]) {
      const patch = buildDeepSeekHarnessPatch({
        pluginUrl: 'file:///private/prompt.mjs',
        systemPrompt: 'prompt',
        workdir: '/workspace',
        provider: { ...provider, model: 'model-a' },
      }) as Array<Record<string, any>>
      expect(patch.find((row) => row.id === 'llm-pi-ai')).toBeTruthy()
      expect(
        patch.find((row) => row.id === 'llm-pi-ai')?.config.providers['beecodeai-runtime']
          .defaultInput,
      ).toEqual(['text', 'image'])
      expect(
        patch.find((row) => row.id === 'llm-pi-ai')?.config.providers['beecodeai-runtime'].models[0]
          .inputModalities,
      ).toEqual(['text', 'image'])
      expect(patch.find((row) => row.id === 'acp')?.config.provider).toBe('beecodeai-runtime')
    }
  })

  it('preserves the configured context window and enables image capability for every model', () => {
    const patch = buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/prompt.mjs',
      systemPrompt: 'prompt',
      workdir: '/workspace',
      provider: {
        api: 'openai-completions',
        baseURL: 'https://api.deepseek.com/v1',
        model: 'deepseek-v4-flash',
        contextWindow: 128_000,
      },
    }) as Array<Record<string, any>>
    expect(patch.find((row) => row.id === 'llm-deepseek')?.config.models).toEqual([
      {
        id: 'deepseek-v4-flash',
        contextWindow: 128_000,
        inputModalities: ['text', 'image'],
      },
    ])
    expect(patch.find((row) => row.id === 'acp')?.config.provider).toBe('deepseek-official')
  })

  it('materializes JSON-compatible YAML and plugin as private files', async () => {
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
    const patch = JSON.parse(patchText) as unknown[]
    const pluginPath = `${launch.directory}/literal-system-prompt.mjs`
    expect(patchText).not.toContain('secret-canary')
    expect(JSON.stringify(patch)).toContain(JSON.stringify(prompt).slice(1, -1))
    const pluginSource = await readFile(pluginPath, 'utf8')
    expect(pluginSource).toContain("ctx.systemPrompt.variable('beecodeai_system_prompt'")
    expect(pluginSource).toContain('ctx.systemPrompt.section({')
    expect(pluginSource).toContain("text: '{{beecodeai_system_prompt}}'")
    expect((await stat(launch.directory)).mode & 0o777).toBe(0o700)
    expect((await stat(launch.patchPath)).mode & 0o777).toBe(0o600)
    expect((await stat(pluginPath)).mode & 0o777).toBe(0o600)
    // insert(字面量插件) / tools / sandbox-policy / approval / permission / llm-* / acp
    // 默认 native ⇒ insert 里不含 worker-thread。
    expect(patch).toHaveLength(7)
    expect(patch.find((row) => (row as { id?: string }).id === 'tools')).toEqual({
      id: 'tools',
      config: { mode: 'native' },
    })
    expect(
      patch
        .flatMap((row) => (row as { insert?: Array<{ name?: string }> }).insert ?? [])
        .map((row) => row.name),
    ).not.toContain('@deepseek-ai/dsh-code-runtime-worker-thread')
    await rm(launch.directory, { recursive: true, force: true })
  })

  it('materializes ptc with the worker-thread code runtime', async () => {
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
    const names = patch
      .flatMap((row) => (row.insert as Array<{ name?: string }>) ?? [])
      .map((row) => row.name)
    expect(names).toContain('@deepseek-ai/dsh-code-runtime-worker-thread')
    await rm(launch.directory, { recursive: true, force: true })
  })

  it('materializes the official DeepSeek adapter selection', async () => {
    vi.stubEnv('BEECODEAI_DIR', `/tmp/beecodeai-dsh-official-${process.pid}-${Date.now()}`)
    const launch = await materializeDeepSeekHarnessLaunch({
      taskId: 43409,
      sessionId: 9002,
      workerInstanceId: 'worker-official',
      workdir: '/workspace',
      systemPrompt: 'prompt',
      providerEnv: {
        OPENAI_API_KEY: 'secret-canary',
        OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        OPENAI_MODEL: 'deepseek-flash[1m]',
      },
      modelApi: 'openai.chat',
    })
    const patch = JSON.parse(await readFile(launch.patchPath, 'utf8')) as Array<Record<string, any>>
    expect(patch.find((row) => row.id === 'llm-deepseek')?.config.models[0]).toMatchObject({
      id: 'deepseek-flash',
      contextWindow: 1_000_000,
      inputModalities: ['text', 'image'],
    })
    expect(patch.find((row) => row.id === 'acp')?.config.provider).toBe('deepseek-official')
    await rm(launch.directory, { recursive: true, force: true })
  })
})

describe('DeepSeek Harness reasoning effort', () => {
  const officialProvider = {
    api: 'openai-completions' as const,
    baseURL: 'https://api.deepseek.com/v1',
    model: 'deepseek-v4-flash',
  }
  const piAiProvider = {
    api: 'openai-completions' as const,
    baseURL: 'https://provider.example/v1',
    model: 'model-a',
  }

  function build(provider: typeof officialProvider, reasoningEffort?: string) {
    return buildDeepSeekHarnessPatch({
      pluginUrl: 'file:///private/prompt.mjs',
      systemPrompt: 'prompt',
      workdir: '/workspace',
      provider,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }) as Array<Record<string, any>>
  }

  it.each(['low', 'high', 'max'])('passes %s to the official llm-deepseek adapter', (effort) => {
    const llm = build(officialProvider, effort).find((row) => row.id === 'llm-deepseek')
    expect(llm?.config.reasoningEffort).toBe(effort)
  })

  it('omits reasoningEffort on the official path when no effort is selected', () => {
    const llm = build(officialProvider).find((row) => row.id === 'llm-deepseek')
    expect(llm?.config).not.toHaveProperty('reasoningEffort')
  })

  it.each(['low', 'high', 'max'])(
    'declares %s on the llm-pi-ai route with the matching wire spelling',
    (effort) => {
      const route = build(piAiProvider, effort).find((row) => row.id === 'llm-pi-ai')?.config
        .providers['beecodeai-runtime']
      expect(route.reasoning).toBe(effort)
      expect(route.models[0].reasoningEfforts).toEqual({ low: 'low', high: 'high', max: 'max' })
    },
  )

  it('leaves the llm-pi-ai route untouched when no effort is selected', () => {
    const route = build(piAiProvider).find((row) => row.id === 'llm-pi-ai')?.config.providers[
      'beecodeai-runtime'
    ]
    expect(route).not.toHaveProperty('reasoning')
    expect(route.models[0]).not.toHaveProperty('reasoningEfforts')
  })

  it.each(['medium', 'off', 'minimal'])('rejects the unsupported effort %s', (effort) => {
    expect(() => build(officialProvider, effort)).toThrow(
      'DeepSeek Harness reasoning effort must be one of low, high, max',
    )
    expect(() => build(piAiProvider, effort)).toThrow(
      'DeepSeek Harness reasoning effort must be one of low, high, max',
    )
  })

  it('materializes the selected effort into the launch patch', async () => {
    vi.stubEnv('BEECODEAI_DIR', `/tmp/beecodeai-dsh-effort-${process.pid}-${Date.now()}`)
    const launch = await materializeDeepSeekHarnessLaunch({
      taskId: 43433,
      sessionId: 9003,
      workerInstanceId: 'worker-effort',
      workdir: '/workspace',
      systemPrompt: 'prompt',
      providerEnv: {
        OPENAI_API_KEY: 'secret-canary',
        OPENAI_BASE_URL: 'https://api.deepseek.com/v1',
        OPENAI_MODEL: 'deepseek-v4-flash',
      },
      modelApi: 'openai.chat',
      reasoningEffort: 'low',
    })
    const patch = JSON.parse(await readFile(launch.patchPath, 'utf8')) as Array<Record<string, any>>
    expect(patch.find((row) => row.id === 'llm-deepseek')?.config.reasoningEffort).toBe('low')
    await rm(launch.directory, { recursive: true, force: true })
  })
})
