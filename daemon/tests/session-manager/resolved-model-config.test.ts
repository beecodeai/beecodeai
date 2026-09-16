import { describe, expect, it } from 'vitest'
import { resolveRuntimeModelConfig } from '../../src/session-manager/resolved-model-config'

function materialization(overrides: { toolsMode?: 'native' | 'ptc' | null; provider?: unknown }) {
  return {
    provider: overrides.provider ?? null,
    context: {
      agent: {
        builtinModel: '',
        reasoningEffort: null,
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
    expect(
      resolveRuntimeModelConfig(materialization({ toolsMode: null })).toolsMode,
    ).toBeUndefined()
    expect(resolveRuntimeModelConfig(materialization({})).toolsMode).toBeUndefined()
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
})
