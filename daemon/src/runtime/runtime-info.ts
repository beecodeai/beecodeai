import type {
  RuntimeContextUsageResult,
  RuntimeFact,
  SessionContextUsage,
  SessionRuntimeInfo,
} from './interface'

function unavailable<T>(reason: 'sdk_not_supported' | 'no_data', message: string): RuntimeFact<T> {
  return { status: 'unavailable', reason, message }
}

export function contextUsageFromRuntimeUsage(
  runtime: string,
  usage: RuntimeContextUsageResult,
  observedAt = Date.now(),
): SessionContextUsage {
  const info = runtimeInfoFromContextUsage(runtime, usage, observedAt)
  if (info.context.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: info.context.reason,
      message: info.context.message,
      ...(usage.status === 'unavailable' && usage.detail ? { detail: usage.detail } : {}),
      runtime,
    }
  }
  return {
    status: 'available',
    level: usage.status === 'available' ? usage.level : 'basic',
    usage: {
      ...info.context.value,
      ...(info.model.status === 'available' ? { model: info.model.value } : {}),
      source: info.context.source,
    },
    runtime,
  }
}

export function runtimeInfoFromContextUsage(
  runtime: string,
  usage: RuntimeContextUsageResult,
  observedAt = Date.now(),
): SessionRuntimeInfo {
  if (usage.status === 'unavailable') {
    return {
      runtime,
      context: unavailable(usage.reason, usage.message),
      model: unavailable(usage.reason, usage.message),
      reasoningEffort: unavailable(usage.reason, usage.message),
    }
  }

  const source = usage.usage.source?.trim() || `${runtime}.contextUsage`
  const contextWindow = usage.usage.maxTokens
  const tokensUsed = usage.usage.totalTokens
  const validContext =
    Number.isFinite(contextWindow) &&
    contextWindow > 0 &&
    Number.isFinite(tokensUsed) &&
    tokensUsed >= 0
  const model = usage.usage.model?.trim()

  return {
    runtime,
    context: validContext
      ? {
          status: 'available',
          value: {
            contextWindow,
            tokensUsed,
            tokensLeft: Math.max(contextWindow - tokensUsed, 0),
            usagePercent: Math.min(Math.max((tokensUsed / contextWindow) * 100, 0), 100),
          },
          source,
          observedAt,
        }
      : unavailable('no_data', 'Runtime 尚未报告有效的上下文窗口用量。'),
    model: model
      ? { status: 'available', value: model, source, observedAt }
      : unavailable('no_data', 'Runtime 尚未报告实际模型。'),
    reasoningEffort: unavailable('no_data', 'Runtime 尚未报告实际推理强度。'),
  }
}
