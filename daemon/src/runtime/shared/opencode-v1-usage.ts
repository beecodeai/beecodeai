/**
 * MiMo / OpenCode V1 上下文用量公共实现。
 *
 * 两个 session 类（MimoRuntimeSession / OpenCodeRuntimeSession）消费同一 V1 协议，
 * 用量口径只在这里实现一处，避免两份公式漂移。事实来源（本机 MiMo 0.1.15 实测）：
 *
 * - 用量取自最后一条"已完成"的 assistant 消息的 tokens：MiMo 自身压缩/裁剪就是
 *   `messages.findLast(m => m.info.role === 'assistant' && !!m.info.finish).info.tokens`。
 * - 占用公式 `total || input+output+cache.read+cache.write`（与二进制函数 ri/XVH 一致）。
 *   已完成的 assistant 消息带 `total`，它就是 input+output+reasoning+cache.read+cache.write
 *   （含 reasoning）；`total` 缺失时才用不含 reasoning 的求和回退。
 * - 窗口不由本模块推断：由 worker-adapter 从模型名 [1m]/[128k] 后缀解析后作为构造入参
 *   传入（与 DeepSeekHarnessRuntimeSession 同构）。无窗口时不猜，返回 unavailable。
 */

import type { RuntimeContextUsageResult } from '../interface'

export interface OpencodeAssistantUsage {
  providerID: string
  modelID: string
  totalTokens: number
}

export interface OpencodeV1UsageTrackerOptions {
  /** 运行时标识，用于不可用文案与 source 前缀。 */
  runtime: 'mimocode' | 'opencode'
  /** 模型窗口（模型名后缀解析）。未知时不传，getContextUsage 返回 unavailable。 */
  contextWindow?: number
}

/**
 * 从 message.updated 的 info 提取用量快照。
 * 只接受已完成的 assistant 消息（`role==='assistant'` 且 `finish` 为字符串），
 * 字段缺失/非数字/负值返回 null。
 */
export function readAssistantUsage(info: unknown): OpencodeAssistantUsage | null {
  if (!info || typeof info !== 'object') return null
  const message = info as Record<string, unknown>
  if (message.role !== 'assistant') return null
  if (typeof message.finish !== 'string') return null
  const providerID = message.providerID
  const modelID = message.modelID
  if (typeof providerID !== 'string' || providerID.length === 0) return null
  if (typeof modelID !== 'string' || modelID.length === 0) return null

  const tokens = asRecord(message.tokens)
  if (!tokens) return null
  const input = numberField(tokens, 'input')
  const output = numberField(tokens, 'output')
  const cache = asRecord(tokens.cache)
  const cacheRead = cache ? numberField(cache, 'read') : undefined
  const cacheWrite = cache ? numberField(cache, 'write') : undefined
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  ) {
    return null
  }
  const total = numberField(tokens, 'total')
  const totalTokens = total ?? input + output + cacheRead + cacheWrite
  if (!Number.isFinite(totalTokens) || totalTokens < 0) return null
  return { providerID, modelID, totalTokens }
}

/**
 * 事件驱动的用量缓存 + 窗口。
 *
 * 与 DeepSeekHarnessRuntimeSession 同构：窗口在构造期给定，事件只更新 used。
 * MiMo/OpenCode 的事件不带窗口，故窗口只用构造值（引擎将来上报再覆盖）。
 */
export class OpencodeV1UsageTracker {
  private usage: OpencodeAssistantUsage | null = null
  private readonly runtime: OpencodeV1UsageTrackerOptions['runtime']
  private readonly contextWindow: number | undefined

  constructor(options: OpencodeV1UsageTrackerOptions) {
    this.runtime = options.runtime
    this.contextWindow = options.contextWindow
  }

  /** 消费 message.updated 的 info；非已完成 assistant 消息忽略。 */
  observe(info: unknown): void {
    const usage = readAssistantUsage(info)
    if (usage) this.usage = usage
  }

  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    const usage = this.usage
    if (!usage) return this.unavailable('尚未上报上下文用量。')
    const maxTokens = this.contextWindow
    if (typeof maxTokens !== 'number' || !Number.isFinite(maxTokens) || maxTokens <= 0) {
      return this.unavailable('模型未声明上下文窗口。')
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
        source: `${this.runtime}.v1.assistant.tokens`,
      },
    }
  }

  private unavailable(message: string): RuntimeContextUsageResult {
    const label = this.runtime === 'mimocode' ? 'MiMo' : 'OpenCode'
    return { status: 'unavailable', reason: 'no_data', message: `${label} ${message}` }
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : null
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
