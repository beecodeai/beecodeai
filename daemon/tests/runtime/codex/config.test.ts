import { describe, expect, it } from 'vitest'
import {
  buildCodexArgs,
  buildThreadResumeParams,
  buildThreadStartParams,
  isMissingCodexRolloutError,
  parseCodexConfig,
  resolveCodexAutoCompactTokenLimit,
} from '../../../src/runtime/codex/config'

describe('Codex runtime configuration', () => {
  it('uses medium effort when the environment value is absent or blank', () => {
    expect(parseCodexConfig({ OPENAI_API_KEY: 'key' }).effort).toBe('medium')
    expect(
      parseCodexConfig({ OPENAI_API_KEY: 'key', OPENAI_MODEL_REASONING_EFFORT: '  ' }).effort,
    ).toBe('medium')
  })

  it('leaves effort undefined in builtin mode so codex keeps its own config default', () => {
    expect(parseCodexConfig({})).toMatchObject({ apiKey: '', effort: undefined })
  })

  it('builds builtin args without forcing a product model provider', () => {
    const args = buildCodexArgs({
      appServerProviderId: 'beecodeai',
      trustedProjectPath: '/work',
      useCustomProvider: false,
    })
    expect(args.some((arg) => arg.includes('model_provider'))).toBe(false)
    expect(args.some((arg) => arg.includes('model_providers'))).toBe(false)
  })

  it('trims and validates an explicit reasoning effort', () => {
    expect(
      parseCodexConfig({ OPENAI_API_KEY: 'key', OPENAI_MODEL_REASONING_EFFORT: ' high ' }).effort,
    ).toBe('high')
    expect(() =>
      parseCodexConfig({ OPENAI_API_KEY: 'key', OPENAI_MODEL_REASONING_EFFORT: 'maximum' }),
    ).toThrow('OPENAI_MODEL_REASONING_EFFORT')
  })

  it('normalizes model context suffixes and explicitly provided context windows', () => {
    expect(
      parseCodexConfig({
        OPENAI_API_KEY: 'key',
        OPENAI_MODEL: 'mimo-v2[1m]',
        OPENAI_MODEL_CONTEXT_WINDOW: '128000',
      }),
    ).toMatchObject({ model: 'mimo-v2', catalogWindow: 128000 })
  })

  it('resolves the auto-compaction token limit from the declared window and percent', () => {
    expect(
      resolveCodexAutoCompactTokenLimit({
        contextWindow: 200_000,
        contextCompactionPercent: 80,
      }),
    ).toBe(160_000)
    expect(
      resolveCodexAutoCompactTokenLimit({
        contextWindow: 200_000,
        contextCompactionPercent: null,
      }),
    ).toBe(140_000)
    expect(
      resolveCodexAutoCompactTokenLimit({
        contextWindow: 123_457,
        contextCompactionPercent: 70,
      }),
    ).toBe(86_419)
  })

  it('omits the auto-compaction token limit when no window is declared', () => {
    expect(
      resolveCodexAutoCompactTokenLimit({
        contextCompactionPercent: 80,
      }),
    ).toBeUndefined()
  })

  it('uses canonical Codex snake-case TOML keys and escapes string values', () => {
    const args = buildCodexArgs({
      appServerProviderId: 'beecodeai',
      trustedProjectPath: '/workspace/a',
      baseUrl: 'https://example.test/a"\\b',
      model: 'model"name',
      useCustomProvider: true,
    })

    expect(args).toEqual(
      expect.arrayContaining([
        'model_providers.beecodeai.base_url="https://example.test/a\\"\\\\b"',
        'model_providers.beecodeai.wire_api="responses"',
        'model_provider="beecodeai"',
        'sandbox_mode="danger-full-access"',
        'approval_policy="never"',
        'allow_login_shell=false',
        'model="model\\"name"',
      ]),
    )
    expect(
      args.some((arg) => arg.includes('modelProviders') || arg.startsWith('modelProvider=')),
    ).toBe(false)
    expect(args.filter((arg) => arg === 'allow_login_shell=false')).toHaveLength(1)
  })

  it('trusts the current project through a process-local Codex config override', () => {
    const args = buildCodexArgs({
      appServerProviderId: 'beecodeai',
      trustedProjectPath: '/opt/beecodeai/tasks/43436/workdirs/53',
      useCustomProvider: false,
    })

    expect(args).toEqual(
      expect.arrayContaining([
        'projects={ "/opt/beecodeai/tasks/43436/workdirs/53" = { trust_level = "trusted" } }',
      ]),
    )
  })

  it('builds new-thread params with non-empty developer instructions only', () => {
    expect(
      buildThreadStartParams({ workdir: '/work', model: 'gpt', developerInstructions: 'prompt' }),
    ).toEqual({
      cwd: '/work',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      experimentalRawEvents: false,
      model: 'gpt',
      developerInstructions: 'prompt',
    })
    expect(
      buildThreadStartParams({ workdir: '/work', developerInstructions: '  ' }),
    ).not.toHaveProperty('developerInstructions')
  })

  it('builds resume params with non-empty developer instructions and BeeCodeAI execution settings', () => {
    expect(
      buildThreadResumeParams({
        threadId: 'thread-1',
        workdir: '/work',
        model: 'gpt',
        developerInstructions: 'resume prompt',
      }),
    ).toEqual({
      threadId: 'thread-1',
      cwd: '/work',
      approvalPolicy: 'never',
      sandbox: 'danger-full-access',
      model: 'gpt',
      persistExtendedHistory: false,
      developerInstructions: 'resume prompt',
    })
    expect(buildThreadResumeParams({ threadId: 'thread-1', workdir: '/work' })).not.toHaveProperty(
      'developerInstructions',
    )
    expect(
      buildThreadResumeParams({
        threadId: 'thread-1',
        workdir: '/work',
        developerInstructions: '  ',
      }),
    ).not.toHaveProperty('developerInstructions')
  })

  it('recognizes missing-rollout resume errors without matching unrelated errors', () => {
    expect(isMissingCodexRolloutError(new Error('no rollout found for thread id abc'))).toBe(true)
    expect(isMissingCodexRolloutError(new Error('thread not found'))).toBe(false)
  })
})
