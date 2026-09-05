import { readFile, rm, stat } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import {
  buildDeepSeekHarnessPatch,
  materializeDeepSeekHarnessLaunch,
  resolveDeepSeekHarnessProvider,
} from '../../../src/runtime/deepseekharness/config'

describe('DeepSeek Harness launch config', () => {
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
})
