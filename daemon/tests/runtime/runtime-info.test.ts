import { describe, expect, it } from 'vitest'
import {
  contextUsageFromRuntimeUsage,
  runtimeInfoFromContextUsage,
} from '../../src/runtime/runtime-info'

describe('runtimeInfoFromContextUsage', () => {
  it('projects canonical context and actual model from one Runtime observation', () => {
    const result = runtimeInfoFromContextUsage(
      'claude',
      {
        status: 'available',
        level: 'full',
        usage: {
          totalTokens: 25,
          maxTokens: 100,
          percentage: 25,
          model: ' claude-opus-4-1 ',
          source: 'claude.sdk.getContextUsage',
        },
      },
      123,
    )

    expect(result).toEqual({
      runtime: 'claude',
      context: {
        status: 'available',
        value: { contextWindow: 100, tokensUsed: 25, tokensLeft: 75, usagePercent: 25 },
        source: 'claude.sdk.getContextUsage',
        observedAt: 123,
      },
      model: {
        status: 'available',
        value: 'claude-opus-4-1',
        source: 'claude.sdk.getContextUsage',
        observedAt: 123,
      },
      reasoningEffort: {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Runtime 尚未报告实际推理强度。',
      },
    })
  })

  it('keeps valid model data when context numbers are unavailable', () => {
    const result = runtimeInfoFromContextUsage('qwencode', {
      status: 'available',
      level: 'full',
      usage: { totalTokens: 10, maxTokens: 0, percentage: 0, model: 'qwen3-coder' },
    })

    expect(result.context).toMatchObject({ status: 'unavailable', reason: 'no_data' })
    expect(result.model).toMatchObject({ status: 'available', value: 'qwen3-coder' })
  })

  it('clamps derived values and makes the legacy response a projection of canonical context', () => {
    const usage = {
      status: 'available' as const,
      level: 'basic' as const,
      usage: { totalTokens: 120, maxTokens: 100, percentage: 999, source: 'kimi.acp' },
    }
    expect(runtimeInfoFromContextUsage('kimicode', usage, 1).context).toMatchObject({
      value: { contextWindow: 100, tokensUsed: 120, tokensLeft: 0, usagePercent: 100 },
    })
    expect(contextUsageFromRuntimeUsage('kimicode', usage, 1)).toEqual({
      status: 'available',
      level: 'basic',
      usage: {
        contextWindow: 100,
        tokensUsed: 120,
        tokensLeft: 0,
        usagePercent: 100,
        source: 'kimi.acp',
      },
      runtime: 'kimicode',
    })
  })

  it.each(['sdk_not_supported', 'no_data'] as const)(
    'preserves the Runtime unavailable reason %s for every field',
    (reason) => {
      const result = runtimeInfoFromContextUsage('codex', {
        status: 'unavailable',
        reason,
        message: 'unavailable',
      })
      expect(result.context).toEqual({ status: 'unavailable', reason, message: 'unavailable' })
      expect(result.model).toEqual({ status: 'unavailable', reason, message: 'unavailable' })
      expect(result.reasoningEffort).toEqual({
        status: 'unavailable',
        reason,
        message: 'unavailable',
      })
    },
  )
})
