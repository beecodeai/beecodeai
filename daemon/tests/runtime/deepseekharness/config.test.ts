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
        { id: 'system-prompt', config: { persona: '{{beecodeai_system_prompt}}' } },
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
    expect(await readFile(pluginPath, 'utf8')).toContain(
      "ctx.systemPrompt.variable('beecodeai_system_prompt'",
    )
    expect((await stat(launch.directory)).mode & 0o777).toBe(0o700)
    expect((await stat(launch.patchPath)).mode & 0o777).toBe(0o600)
    expect((await stat(pluginPath)).mode & 0o777).toBe(0o600)
    expect(patch).toHaveLength(7)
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
