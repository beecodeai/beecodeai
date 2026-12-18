import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { describe, expect, it, vi } from 'vitest'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'
import {
  type ManagedRuntimeWorkerDefinition,
  managedRuntimeWorkerDefinitions,
} from '../../../src/runtime/worker/runtime-worker-definition'
import type { CreateRuntimeWorkerSessionOptions } from '../../../src/runtime/worker/runtime-worker-factory'
import { buildSystemPrompt } from '../../../src/services/system-prompt'

const buildOptions: CreateRuntimeWorkerSessionOptions = {
  registry: {} as never,
  scope: {} as never,
  serverUrl: 'https://server.example.test',
  sessionId: 586789,
  taskId: 1019,
  agentId: 529838,
  workdir: '/workdir',
  context: undefined,
  providerEnv: { OPENAI_API_KEY: 'key-a' },
  modelProviderId: 462068,
  runtimeSessionId: undefined,
  runtimeType: 'mimocode',
}

const definitionContext = {
  serverUrl: 'https://server.example.test',
  daemonUrl: 'http://127.0.0.1:3000',
  cliBinDir: '/cli-bin',
  wrappersDir: '/wrappers',
  workerInstanceId: 'worker-1',
  codexCatalogDir: '/runtime-private/codex',
  resolvedEnv: { HOME: '/home/user', PATH: '/usr/bin' },
}

describe('ManagedRuntimeWorkerDefinition registry', () => {
  it('provides exactly one host/Worker definition for every managed Runtime', () => {
    expect(Object.keys(managedRuntimeWorkerDefinitions).sort()).toEqual(
      [...MANAGED_RUNTIME_TYPES].sort(),
    )

    for (const runtimeType of MANAGED_RUNTIME_TYPES) {
      const definition: ManagedRuntimeWorkerDefinition =
        managedRuntimeWorkerDefinitions[runtimeType]
      expect(definition.runtimeType).toBe(runtimeType)
      expect(definition.buildStartConfig).toEqual(expect.any(Function))
      expect(definition.load).toEqual(expect.any(Function))
    }
  })

  it('builds OpenCode without a private V2 config path', () => {
    const config = managedRuntimeWorkerDefinitions.opencode.buildStartConfig(
      { ...buildOptions, runtimeType: 'opencode' },
      '/stores/session.sqlite',
      definitionContext,
    )

    expect(config).not.toHaveProperty('opencodeConfigDir')
  })

  it('materializes per-session OpenCode system prompt file and cleans it', async () => {
    const dataDir = `/tmp/beecodeai-opencode-definition-${process.pid}-${Date.now()}`
    vi.stubEnv('BEECODEAI_DIR', dataDir)
    const definition = managedRuntimeWorkerDefinitions.opencode
    const config = await definition.buildStartConfig(
      { ...buildOptions, runtimeType: 'opencode', context: {} as never },
      '/stores/session.sqlite',
      definitionContext,
    )
    expect(config.systemPromptFile).toBe(`${dataDir}/runtime/opencode/586789.md`)
    expect(existsSync(config.systemPromptFile!)).toBe(true)
    expect(await readFile(config.systemPromptFile!, 'utf8')).toBe(buildSystemPrompt())
    await definition.cleanPrivateFiles?.(config)
    expect(existsSync(config.systemPromptFile!)).toBe(false)
  })

  it('materializes the MiMo system prompt file on the daemon side and gates on context', async () => {
    const dataDir = `/tmp/beecodeai-mimo-definition-${process.pid}-${Date.now()}`
    vi.stubEnv('BEECODEAI_DIR', dataDir)
    const definition = managedRuntimeWorkerDefinitions.mimocode

    const config = await definition.buildStartConfig(
      { ...buildOptions, context: {} as never },
      '/stores/session.sqlite',
      definitionContext,
    )
    expect(config.systemPromptFile).toBe(`${dataDir}/runtime/system-prompt.md`)
    expect(existsSync(config.systemPromptFile!)).toBe(true)
    expect(await readFile(config.systemPromptFile!, 'utf8')).toBe(buildSystemPrompt())

    const withoutContext = await definition.buildStartConfig(
      { ...buildOptions, context: undefined },
      '/stores/session.sqlite',
      definitionContext,
    )
    expect(withoutContext.systemPromptFile).toBeUndefined()
  })

  it('keeps the PI config overlay in the task dir and sessions in session-stores', () => {
    const dataDir = `/tmp/beecodeai-pi-definition-${process.pid}-${Date.now()}`
    vi.stubEnv('BEECODEAI_DIR', dataDir)

    const config = managedRuntimeWorkerDefinitions.pi.buildStartConfig(
      { ...buildOptions, runtimeType: 'pi', providerEnv: {} },
      '/stores/session.sqlite',
      definitionContext,
    )

    expect(config.piAgentDir).toBe(`${dataDir}/tasks/1019/sessions/pi-agent-586789`)
    expect(config.piSessionsRoot).toBe(`${dataDir}/session-stores/1019/pi`)
    expect(config.piCodemode).toBeUndefined()

    const codemodeConfig = managedRuntimeWorkerDefinitions.pi.buildStartConfig(
      { ...buildOptions, runtimeType: 'pi', providerEnv: {}, toolsMode: 'codemode' },
      '/stores/session.sqlite',
      definitionContext,
    )
    expect(codemodeConfig.piCodemode).toBe(true)
  })

  it('materializes and cleans DeepSeek Harness Worker-private launch files', async () => {
    vi.stubEnv('BEECODEAI_DIR', `/tmp/beecodeai-dsh-definition-${process.pid}-${Date.now()}`)
    const definition = managedRuntimeWorkerDefinitions.deepseekharness
    const config = await definition.buildStartConfig(
      {
        ...buildOptions,
        runtimeType: 'deepseekharness',
        modelApi: 'openai.chat',
        reasoningEffort: 'high',
        providerEnv: {
          OPENAI_API_KEY: 'secret-canary',
          OPENAI_BASE_URL: 'https://provider.example/v1',
          OPENAI_MODEL: 'model-a[128k]',
        },
      },
      '/stores/session.sqlite',
      definitionContext,
    )

    expect(config).toMatchObject({
      runtimeType: 'deepseekharness',
      modelApi: 'openai.chat',
      reasoningEffort: 'high',
      deepseekHarnessDir: expect.any(String),
      deepseekHarnessPatch: expect.any(String),
    })
    expect(existsSync(config.deepseekHarnessPatch!)).toBe(true)
    // The Agent's reasoning effort must reach the generated patch, not just the
    // Worker start config (this link bypasses `materializeDeepSeekHarnessLaunch`).
    const patch = JSON.parse(await readFile(config.deepseekHarnessPatch!, 'utf8')) as Array<
      Record<string, any>
    >
    const route = patch.find((row) => row.id === 'llm-pi-ai')?.config.providers['beecodeai-runtime']
    expect(route.reasoning).toBe('high')
    await definition.cleanPrivateFiles?.(config)
    expect(existsSync(config.deepseekHarnessDir!)).toBe(false)
  })
})
