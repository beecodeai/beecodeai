import { describe, expect, it } from 'vitest'
import {
  OpencodeV1UsageTracker,
  readAssistantUsage,
} from '../../../src/runtime/shared/opencode-v1-usage'

function assistantMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    role: 'assistant',
    finish: 'stop',
    providerID: 'provider-a',
    modelID: 'model-a',
    tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 1000, write: 2 } },
    ...overrides,
  }
}

describe('readAssistantUsage', () => {
  it('uses total when present (includes reasoning)', () => {
    const usage = readAssistantUsage(
      assistantMessage({
        tokens: {
          total: 1127,
          input: 100,
          output: 20,
          reasoning: 5,
          cache: { read: 1000, write: 2 },
        },
      }),
    )
    expect(usage).toEqual({ providerID: 'provider-a', modelID: 'model-a', totalTokens: 1127 })
  })

  it('falls back to input+output+cache.read+cache.write when total is absent', () => {
    const usage = readAssistantUsage(assistantMessage())
    expect(usage?.totalTokens).toBe(1122)
  })

  it('ignores messages without finish', () => {
    const message = assistantMessage()
    delete message.finish
    expect(readAssistantUsage(message)).toBeNull()
  })

  it('ignores non-assistant roles', () => {
    expect(readAssistantUsage(assistantMessage({ role: 'user' }))).toBeNull()
  })

  it('ignores messages with missing or invalid fields', () => {
    expect(readAssistantUsage(null)).toBeNull()
    expect(readAssistantUsage({ role: 'assistant', finish: 'stop' })).toBeNull()
    expect(readAssistantUsage(assistantMessage({ providerID: undefined }))).toBeNull()
    expect(readAssistantUsage(assistantMessage({ modelID: '' }))).toBeNull()
    expect(readAssistantUsage(assistantMessage({ tokens: undefined }))).toBeNull()
    expect(
      readAssistantUsage(assistantMessage({ tokens: { input: 1, output: 2, cache: { read: 3 } } })),
    ).toBeNull()
    expect(
      readAssistantUsage(
        assistantMessage({ tokens: { input: 'x', output: 2, cache: { read: 3, write: 4 } } }),
      ),
    ).toBeNull()
  })
})

describe('OpencodeV1UsageTracker', () => {
  it('returns unavailable before any completed assistant message', async () => {
    const tracker = new OpencodeV1UsageTracker({ runtime: 'mimocode', contextWindow: 100000 })
    await expect(tracker.getContextUsage()).resolves.toEqual({
      status: 'unavailable',
      reason: 'no_data',
      message: 'MiMo 尚未上报上下文用量。',
    })
  })

  it('returns unavailable when the model window is not declared', async () => {
    const tracker = new OpencodeV1UsageTracker({ runtime: 'opencode' })
    tracker.observe(assistantMessage())
    await expect(tracker.getContextUsage()).resolves.toMatchObject({
      status: 'unavailable',
      reason: 'no_data',
    })
  })

  it('returns basic usage with the configured window', async () => {
    const tracker = new OpencodeV1UsageTracker({ runtime: 'opencode', contextWindow: 128000 })
    tracker.observe(assistantMessage())
    await expect(tracker.getContextUsage()).resolves.toEqual({
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: 1122,
        maxTokens: 128000,
        rawMaxTokens: 128000,
        percentage: (1122 / 128000) * 100,
        model: 'model-a',
        source: 'opencode.v1.assistant.tokens',
      },
    })
  })

  it('keeps the last valid snapshot and ignores unfinished updates', async () => {
    const tracker = new OpencodeV1UsageTracker({ runtime: 'mimocode', contextWindow: 1000 })
    tracker.observe(
      assistantMessage({ tokens: { input: 1, output: 2, cache: { read: 3, write: 4 } } }),
    )
    const unfinished = assistantMessage({
      tokens: { input: 9, output: 9, cache: { read: 9, write: 9 } },
    })
    delete unfinished.finish
    tracker.observe(unfinished)
    const result = await tracker.getContextUsage()
    expect(result).toMatchObject({ status: 'available', usage: { totalTokens: 10 } })
  })
})
