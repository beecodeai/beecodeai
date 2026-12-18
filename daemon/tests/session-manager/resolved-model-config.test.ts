import { describe, expect, it } from 'vitest'
import { resolveRuntimeModelConfig } from '../../src/session-manager/resolved-model-config'

function materialization(overrides: {
  toolsMode?: 'native' | 'ptc' | null
  provider?: unknown
  runtimeType?: string
  builtinModel?: string
  reasoningEffort?: string | null
}) {
  return {
    provider: overrides.provider ?? null,
    context: {
      agent: {
        runtimeType: overrides.runtimeType ?? 'claude',
        builtinModel: overrides.builtinModel ?? '',
        reasoningEffort: overrides.reasoningEffort ?? null,
        ...(overrides.toolsMode === undefined ? {} : { toolsMode: overrides.toolsMode }),
      },
    },
  } as never
}

describe('resolveRuntimeModelConfig — tools mode', () => {
  it('passes toolsMode through and omits it when absent or null', () => {
    expect(resolveRuntimeModelConfig(materialization({ toolsMode: 'ptc' })).toolsMode).toBe('ptc')
    expect(resolveRuntimeModelConfig(materialization({ toolsMode: 'native' })).toolsMode).toBe(
      'native',
    )
    expect(resolveRuntimeModelConfig(materialization({ toolsMode: 'codemode' })).toolsMode).toBe(
      'codemode',
    )
    expect(
      resolveRuntimeModelConfig(materialization({ toolsMode: null })).toolsMode,
    ).toBeUndefined()
    expect(resolveRuntimeModelConfig(materialization({})).toolsMode).toBeUndefined()
  })

  it('builtin mode omits reasoningEffort but keeps toolsMode', () => {
    const config = resolveRuntimeModelConfig(
      materialization({ toolsMode: 'ptc', reasoningEffort: 'high' }),
    )
    expect(config.providerEnv).toEqual({})
    expect(config.reasoningEffort).toBeUndefined()
    expect(config.toolsMode).toBe('ptc')
  })

  it('maps Antigravity builtin concrete model + effort, and omits both for default or other runtimes', () => {
    expect(
      resolveRuntimeModelConfig(
        materialization({
          runtimeType: 'antigravity',
          builtinModel: ' gemini-4-carbon ',
          reasoningEffort: ' medium ',
        }),
      ),
    ).toEqual({
      providerEnv: {},
      builtinModel: 'gemini-4-carbon',
      reasoningEffort: 'medium',
    })
    expect(
      resolveRuntimeModelConfig(
        materialization({
          runtimeType: 'antigravity',
          builtinModel: '',
          reasoningEffort: 'medium',
        }),
      ),
    ).toEqual({ providerEnv: {} })
    expect(
      resolveRuntimeModelConfig(
        materialization({
          runtimeType: 'antigravity',
          builtinModel: 'gemini-4-carbon',
          reasoningEffort: '  ',
        }),
      ),
    ).toEqual({ providerEnv: {}, builtinModel: 'gemini-4-carbon' })
    expect(
      resolveRuntimeModelConfig(
        materialization({
          runtimeType: 'claude',
          builtinModel: 'gemini-4-carbon',
          reasoningEffort: 'medium',
        }),
      ),
    ).toEqual({ providerEnv: {} })
  })

  it('injects CODEBUDDY_MODEL only for a CodeBuddy builtin model', () => {
    expect(
      resolveRuntimeModelConfig(
        materialization({ runtimeType: 'codebuddy', builtinModel: 'model-a' }),
      ).providerEnv,
    ).toEqual({ CODEBUDDY_MODEL: 'model-a' })
    expect(
      resolveRuntimeModelConfig(materialization({ runtimeType: 'claude', builtinModel: 'model-a' }))
        .providerEnv,
    ).toEqual({})
  })

  it('passes toolsMode through the provider branch as well', () => {
    const config = resolveRuntimeModelConfig(
      materialization({
        toolsMode: 'ptc',
        provider: {
          providerId: 1,
          apiKey: 'key',
          baseUrl: 'https://provider.test',
          modelId: 'model-a',
          modelApi: 'anthropic.messages',
          reasoningEffort: null,
        },
      }),
    )
    expect(config.toolsMode).toBe('ptc')
    expect(config.modelApi).toBe('anthropic.messages')
  })

  it('maps google.generative-ai providers to Gemini provider env', () => {
    const config = resolveRuntimeModelConfig(
      materialization({
        toolsMode: 'native',
        reasoningEffort: 'high',
        provider: {
          providerId: 7,
          apiKey: 'gemini-key',
          baseUrl: 'https://gemini-provider.test',
          modelId: 'gemini-4-hydrogen',
          modelApi: 'google.generative-ai',
          reasoningEffort: 'high',
        },
      }),
    )
    expect(config).toEqual({
      providerEnv: {
        GEMINI_API_KEY: 'gemini-key',
        GOOGLE_GEMINI_BASE_URL: 'https://gemini-provider.test',
        GEMINI_MODEL: 'gemini-4-hydrogen',
      },
      modelApi: 'google.generative-ai',
      modelProviderId: 7,
      originalBaseUrl: 'https://gemini-provider.test',
      reasoningEffort: 'high',
      toolsMode: 'native',
    })
  })
})
