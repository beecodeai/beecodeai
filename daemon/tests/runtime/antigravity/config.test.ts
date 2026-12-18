import { describe, expect, it, vi } from 'vitest'
import {
  parseAntigravityModelSelection,
  resolveAntigravityEnvironment,
} from '../../../src/runtime/antigravity/config'
import {
  applyAntigravityModelConfig,
  resolveAntigravityRequestedModel,
} from '../../../src/runtime/antigravity/worker-adapter'

const MODEL_OPTIONS = [
  {
    id: 'model',
    currentValue: 'gemini-3.1-pro',
    options: [{ value: 'gemini-3.1-pro' }, { value: 'gemini-4-neon' }],
  },
  { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
]

describe('antigravity config', () => {
  it('builds builtin env by stripping host provider env and disabling auto update', () => {
    const plan = resolveAntigravityEnvironment({
      runtimeEnv: {
        PATH: '/bin',
        GEMINI_API_KEY: 'host-key',
        GOOGLE_GEMINI_BASE_URL: 'https://host.test',
        AGY_LLM_GATEWAY_URL: 'https://gateway.test',
        HOME: '/home/u',
      },
    })
    expect(plan.authMethod).toBe('oauth-personal')
    expect(plan.env).toEqual({
      PATH: '/bin',
      HOME: '/home/u',
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
    })
    expect(plan.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBeUndefined()
  })

  it('maps Gemini provider env, normalizes base url and applies compaction override', () => {
    const plan = resolveAntigravityEnvironment({
      runtimeEnv: { PATH: '/bin' },
      providerEnv: {
        GEMINI_API_KEY: 'gemini-key',
        GOOGLE_GEMINI_BASE_URL: 'https://gemini.test/v1beta///',
        GEMINI_MODEL: 'gemini-4-neon',
      },
      contextCompactionPercent: 80,
    })
    expect(plan).toEqual({
      env: {
        PATH: '/bin',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        AGY_CLI_AUTO_COMPACT_OVERRIDE: '80%',
        GEMINI_API_KEY: 'gemini-key',
        GOOGLE_GEMINI_BASE_URL: 'https://gemini.test/v1beta',
      },
      authMethod: 'gemini-api-key',
      modelId: 'gemini-4-neon',
    })
  })

  it('fails clearly when provider env has no Gemini API key', () => {
    expect(() =>
      resolveAntigravityEnvironment({
        runtimeEnv: {},
        providerEnv: { GEMINI_MODEL: 'gemini-4-neon' },
      }),
    ).toThrow(/GEMINI_API_KEY/)
  })

  it('parses family or variant model selectors with explicit effort precedence', () => {
    expect(parseAntigravityModelSelection('gemini-4-neon')).toEqual({ family: 'gemini-4-neon' })
    expect(parseAntigravityModelSelection('gemini-4-neon-xhigh')).toEqual({
      family: 'gemini-4-neon',
      effort: 'xhigh',
    })
    expect(parseAntigravityModelSelection('gemini-4-neon-high', 'low')).toEqual({
      family: 'gemini-4-neon',
      effort: 'low',
    })
    expect(parseAntigravityModelSelection('gemini-4-neon[1m]', 'medium')).toEqual({
      family: 'gemini-4-neon',
      effort: 'medium',
    })
  })
})

describe('resolveAntigravityRequestedModel', () => {
  it('uses provider plan model first, otherwise builtinModel, and keeps effort only with a model', () => {
    expect(resolveAntigravityRequestedModel('gemini-4-xhigh', 'gemini-4-carbon', 'medium')).toEqual(
      { modelId: 'gemini-4-xhigh', reasoningEffort: 'medium' },
    )
    expect(resolveAntigravityRequestedModel(undefined, ' gemini-4-carbon ', ' medium ')).toEqual({
      builtinModel: 'gemini-4-carbon',
      reasoningEffort: 'medium',
    })
    expect(resolveAntigravityRequestedModel(undefined, 'gemini-4-carbon', undefined)).toEqual({
      builtinModel: 'gemini-4-carbon',
    })
    expect(resolveAntigravityRequestedModel(undefined, '', 'medium')).toEqual({})
    expect(resolveAntigravityRequestedModel(undefined, undefined, undefined)).toEqual({})
  })
})

describe('applyAntigravityModelConfig', () => {
  it('skips model and thought_level requests when using defaults', async () => {
    const conn = { setSessionConfigOption: vi.fn() }
    const result = await applyAntigravityModelConfig(conn, 's', MODEL_OPTIONS, {})
    expect(conn.setSessionConfigOption).not.toHaveBeenCalled()
    expect(result).toEqual({ family: 'gemini-3.1-pro' })
  })

  it('uses builtinModel as an exact ACP model family without variant slug parsing', async () => {
    const conn = {
      setSessionConfigOption: vi.fn(async () => ({
        configOptions: [
          {
            id: 'model',
            currentValue: 'family-high',
            options: [{ value: 'family-high' }, { value: 'other' }],
          },
        ],
      })),
    }
    const result = await applyAntigravityModelConfig(
      conn,
      's',
      [
        {
          id: 'model',
          currentValue: 'other',
          options: [{ value: 'family-high' }, { value: 'other' }],
        },
      ],
      { builtinModel: 'family-high' },
    )
    expect(conn.setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: 's',
      configId: 'model',
      value: 'family-high',
    })
    expect(result).toEqual({ family: 'family-high' })
  })

  it('sets model then effort, validating against configOptions', async () => {
    const calls: Array<{ sessionId: string; configId: string; value: string }> = []
    const conn = {
      setSessionConfigOption: vi.fn(
        async (params: { sessionId: string; configId: string; value: string }) => {
          calls.push(params)
          if (params.configId === 'model')
            return {
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-neon', options: MODEL_OPTIONS[0]!.options },
                {
                  id: 'thought_level',
                  currentValue: 'low',
                  options: [
                    { value: 'low' },
                    { value: 'medium' },
                    { value: 'high' },
                    { value: 'xhigh' },
                  ],
                },
              ],
            }
          return {
            configOptions: [
              { id: 'model', currentValue: 'gemini-4-neon', options: MODEL_OPTIONS[0]!.options },
              {
                id: 'thought_level',
                currentValue: 'xhigh',
                options: [
                  { value: 'low' },
                  { value: 'medium' },
                  { value: 'high' },
                  { value: 'xhigh' },
                ],
              },
            ],
          }
        },
      ),
    }
    const result = await applyAntigravityModelConfig(conn, 'session-1', MODEL_OPTIONS, {
      modelId: 'gemini-4-neon-xhigh',
    })
    expect(result).toEqual({ family: 'gemini-4-neon', effort: 'xhigh' })
    expect(calls).toEqual([
      { sessionId: 'session-1', configId: 'model', value: 'gemini-4-neon' },
      { sessionId: 'session-1', configId: 'thought_level', value: 'xhigh' },
    ])
  })

  it('rejects unsupported model and effort with allowed values', async () => {
    const conn = { setSessionConfigOption: vi.fn() }
    await expect(
      applyAntigravityModelConfig(conn, 's', MODEL_OPTIONS, { modelId: 'gemini-9-unknown' }),
    ).rejects.toThrow(/不支持模型.*gemini-3\.1-pro.*gemini-4-neon/u)
    await expect(
      applyAntigravityModelConfig(conn, 's', MODEL_OPTIONS, {
        modelId: 'gemini-3.1-pro',
        reasoningEffort: 'medium',
      }),
    ).rejects.toThrow(/不支持.*reasoning effort.*low.*high/u)
    expect(conn.setSessionConfigOption).not.toHaveBeenCalled()
  })
})
