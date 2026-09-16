import { describe, expect, it } from 'vitest'
import type { UsageDailyRow, UsageSourceReport } from '@/lib/sdk/modules/usage'
import {
  combineDailyUsage,
  combineUsageModels,
  formatDuration,
  sortUsageSources,
} from '@/pages/usage/usage-format'

const emptyTokenUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheCreationTokens: 0,
  totalTokens: 0,
  cacheHitRate: null,
}

function okSource(
  source: UsageSourceReport['source'],
  totalTokens: number,
  models: { model: string; totalTokens: number }[] = [],
  daily: UsageDailyRow[] = [],
): UsageSourceReport {
  return {
    source,
    status: 'ok',
    totals: { ...emptyTokenUsage, totalTokens },
    daily,
    models: models.map((model) => ({ ...emptyTokenUsage, ...model })),
  }
}

describe('用量页时间格式', () => {
  it('formats report generation duration', () => {
    expect(formatDuration(999)).toBe('999ms')
    expect(formatDuration(1_250)).toBe('1.3 秒')
  })
})

describe('Runtime 排序', () => {
  it('sorts ok sources by total tokens descending', () => {
    const sorted = sortUsageSources([
      okSource('claude', 100),
      okSource('codex', 300),
      okSource('goose', 200),
    ])
    expect(sorted.map((source) => source.source)).toEqual(['codex', 'goose', 'claude'])
  })

  it('keeps unavailable and error sources after ok ones in their original order', () => {
    const sorted = sortUsageSources([
      { source: 'claude', status: 'unavailable' },
      okSource('codex', 10),
      { source: 'goose', status: 'error', error: 'boom' },
    ])
    expect(sorted.map((source) => source.source)).toEqual(['codex', 'claude', 'goose'])
  })
})

describe('模型用量全局排序', () => {
  it('sorts models across sources by total tokens descending', () => {
    const models = combineUsageModels([
      okSource('claude', 100, [
        { model: 'glm-5.3', totalTokens: 137_460_000 },
        { model: 'mimo-v2.5-pro', totalTokens: 956_890 },
      ]),
      okSource('codex', 200, [
        { model: 'gpt-5.6-sol', totalTokens: 2_330_000_000 },
        { model: 'gpt-5.6-terra', totalTokens: 91_720_000 },
      ]),
    ])

    expect(models.map((model) => `${model.source}:${model.model}`)).toEqual([
      'codex:gpt-5.6-sol',
      'claude:glm-5.3',
      'codex:gpt-5.6-terra',
      'claude:mimo-v2.5-pro',
    ])
  })

  it('keeps the same model from different sources as separate rows', () => {
    const models = combineUsageModels([
      okSource('claude', 100, [{ model: 'mimo-v2.5-pro', totalTokens: 10 }]),
      okSource('codex', 100, [{ model: 'mimo-v2.5-pro', totalTokens: 20 }]),
    ])
    expect(models).toHaveLength(2)
    expect(models.map((model) => model.source)).toEqual(['codex', 'claude'])
  })

  it('breaks ties by model name then source for a stable order', () => {
    const models = combineUsageModels([
      okSource('goose', 0, [{ model: 'b', totalTokens: 50 }]),
      okSource('claude', 0, [{ model: 'a', totalTokens: 50 }]),
      okSource('codex', 0, [{ model: 'a', totalTokens: 50 }]),
    ])
    expect(models.map((model) => `${model.source}:${model.model}`)).toEqual([
      'claude:a',
      'codex:a',
      'goose:b',
    ])
  })

  it('skips models from unavailable or error sources', () => {
    const models = combineUsageModels([
      { source: 'claude', status: 'unavailable' },
      { source: 'goose', status: 'error', error: 'boom' },
      okSource('codex', 1, [{ model: 'gpt-5.6-sol', totalTokens: 1 }]),
    ])
    expect(models.map((model) => model.model)).toEqual(['gpt-5.6-sol'])
  })
})

describe('每日趋势的调用次数口径', () => {
  const source = (
    name: UsageSourceReport['source'],
    daily: UsageDailyRow[],
  ): UsageSourceReport => ({
    source: name,
    status: 'ok',
    totals: { ...emptyTokenUsage },
    models: [],
    daily,
  })

  it('only accumulates DeepSeek Harness call counts', () => {
    const rows = combineDailyUsage([
      source('deepseekharness', [
        { date: '2026-09-16', ...emptyTokenUsage, totalTokens: 10, callCount: 3 },
      ]),
      source('claude', [
        { date: '2026-09-16', ...emptyTokenUsage, totalTokens: 5, callCount: 100 },
      ]),
    ])
    expect(rows).toEqual([
      expect.objectContaining({ date: '2026-09-16', totalTokens: 15, callCount: 3 }),
    ])
  })

  it('omits the call count when DeepSeek Harness is not among the sources', () => {
    const rows = combineDailyUsage([
      source('claude', [
        { date: '2026-09-16', ...emptyTokenUsage, totalTokens: 5, callCount: 100 },
      ]),
    ])
    expect(rows[0]?.callCount).toBeUndefined()
  })
})
