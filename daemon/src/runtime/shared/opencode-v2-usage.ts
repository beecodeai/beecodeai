/**
 * OpenCode v2 上下文用量：取最近一次完成的模型 step 的 token 用量。
 *
 * v2 的 `session.usage.updated` 是会话累计用量，不代表当前上下文占用；
 * `session.step.ended.tokens` 才是最近一次模型调用的输入/输出/缓存用量。
 * 口径与 MiMo V1 tracker（opencode-v1-usage.ts）对齐：total = input + output + reasoning + cache.read + cache.write。
 */

import type { RuntimeContextUsageResult } from '../interface'

export interface OpenCodeV2TokenUsage {
  input: number
  output: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

export interface OpenCodeV2UsageSnapshot {
  providerID: string
  modelID: string
  totalTokens: number
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** 从 step.ended 的 tokens/model 提取用量；字段非法时返回 null。 */
export function readOpenCodeV2Usage(
  tokens: unknown,
  model: { providerID?: unknown; id?: unknown } | undefined,
): OpenCodeV2UsageSnapshot | null {
  if (!tokens || typeof tokens !== 'object') return null
  const record = tokens as Record<string, unknown>
  const input = finiteNumber(record.input)
  const output = finiteNumber(record.output)
  if (input === undefined || output === undefined) return null
  const reasoning = finiteNumber(record.reasoning) ?? 0
  const cache =
    record.cache && typeof record.cache === 'object'
      ? (record.cache as Record<string, unknown>)
      : {}
  const cacheRead = finiteNumber(cache.read) ?? 0
  const cacheWrite = finiteNumber(cache.write) ?? 0
  const totalTokens = input + output + reasoning + cacheRead + cacheWrite
  if (!Number.isFinite(totalTokens) || totalTokens < 0) return null
  const providerID = typeof model?.providerID === 'string' ? model.providerID : ''
  const modelID = typeof model?.id === 'string' ? model.id : ''
  if (!providerID || !modelID) return null
  return { providerID, modelID, totalTokens }
}

export class OpenCodeV2UsageTracker {
  private usage: OpenCodeV2UsageSnapshot | null = null
  private readonly contextWindow: number | undefined

  constructor(options: { contextWindow?: number } = {}) {
    this.contextWindow = options.contextWindow
  }

  observe(tokens: unknown, model: { providerID?: unknown; id?: unknown } | undefined): void {
    const usage = readOpenCodeV2Usage(tokens, model)
    if (usage) this.usage = usage
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    const usage = this.usage
    if (!usage) {
      return { status: 'unavailable', reason: 'no_data', message: 'OpenCode 尚未上报上下文用量。' }
    }
    const maxTokens = this.contextWindow
    if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0) {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'OpenCode 模型未声明上下文窗口。',
      }
    }
    return {
      status: 'available',
      level: 'basic',
      usage: {
        totalTokens: usage.totalTokens,
        maxTokens,
        rawMaxTokens: maxTokens,
        percentage: (usage.totalTokens / maxTokens) * 100,
        model: usage.modelID,
        source: 'opencode.v2.step.tokens',
      },
    }
  }
}
