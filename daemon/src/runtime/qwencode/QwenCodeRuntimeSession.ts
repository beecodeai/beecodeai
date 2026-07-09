/**
 * QwenCodeRuntimeSession — IRuntimeSession 的 Qwen Code SDK 实现
 *
 * 包装 @qwen-code/sdk 的 query()，实现拉模型接口。
 * 输入通过构造时的 input 流注入（SDK 内部 ProcessTransport 懒拉取 = 天然背压）。
 *
 * 消息直通：Qwen SDKMessage 是 Claude SDKMessage 的 structural superset，
 * 无需转换，直接 yield msg as unknown as SDKMessage。
 *
 * 注意：markTurnStart / turn 边界 / onMessage 回调由 LongLivedSession 代理层统一处理，
 * 本类只需实现 IRuntimeSession 的 4 个方法。
 */

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import type { Query } from '@qwen-code/sdk'
import type { IRuntimeSession, RuntimeContextUsageResult } from '../interface'

/** QwenCodeRuntimeSession 初始化参数 */
export interface QwenCodeSessionInit {
  sessionId: string
  query: Query
}

export class QwenCodeRuntimeSession implements IRuntimeSession {
  readonly sessionId: string
  private readonly query: Query

  constructor(init: QwenCodeSessionInit) {
    this.sessionId = init.sessionId
    this.query = init.query
  }

  // ─── IRuntimeSession 方法 ──────────────────────────────────────

  async *messages(): AsyncGenerator<SDKMessage> {
    for await (const msg of this.query) {
      yield msg as unknown as SDKMessage
    }
  }

  async interrupt(): Promise<void> {
    try {
      await this.query.interrupt()
    } catch {
      // SDK 端 interrupt 抛错时忽略
    }
  }

  async close(): Promise<void> {
    await this.query.close()
  }

  /** 获取当前上下文窗口用量 */
  async getContextUsage(): Promise<RuntimeContextUsageResult> {
    const usage = await this.query.getContextUsage()
    if (!usage) {
      return {
        status: 'unavailable',
        reason: 'no_data',
        message: 'Qwen Code SDK getContextUsage() 返回空数据。',
      }
    }
    return mapQwenUsage(usage)
  }
}

// ─── helpers ──────────────────────────────────────────────────────────

function safeNumber(v: unknown): number {
  if (typeof v === 'number' && !Number.isNaN(v)) return v
  return 0
}

function safeStr(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

/**
 * 将 QwenCode SDK getContextUsage 返回的 Record 映射为统一 ContextUsagePayload。
 *
 * QwenCode CLI 返回字段（与 Claude 不同）：
 *   totalTokens / contextWindowSize / modelName / breakdown / isEstimated / ...
 */
function mapQwenUsage(raw: Record<string, unknown>): RuntimeContextUsageResult {
  const totalTokens = safeNumber(raw.totalTokens)
  const maxTokens = safeNumber(raw.maxTokens ?? raw.contextWindowSize)
  const percentage = safeNumber(
    raw.percentage ?? (maxTokens > 0 ? (totalTokens / maxTokens) * 100 : 0),
  )
  const model = safeStr(raw.model ?? raw.modelName)

  return {
    status: 'available',
    level: 'full',
    usage: {
      totalTokens,
      maxTokens,
      rawMaxTokens: maxTokens,
      percentage,
      model,
      source: 'qwencode.getContextUsage',
    },
  }
}
