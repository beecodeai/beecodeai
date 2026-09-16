/**
 * 测试辅助：过滤 adapter 的生命周期信号。
 *
 * Phase 0 起，`messages()` 会产出 raw control fact 信号（TurnStarted / InputConsumed /
 * ContinuationRequested）。adapter 单测关心的是 SDK 业务输出，应在收集时跳过这些信号。
 */

const LIFECYCLE_SIGNAL_TYPES = new Set(['TurnStarted', 'InputConsumed', 'ContinuationRequested'])

export function isLifecycleSignal(output: unknown): boolean {
  const o = output as { rawContentType?: unknown; raw?: unknown } | null | undefined
  if (o?.rawContentType !== 'control_fact') return false
  const raw = o.raw as { type?: unknown } | null | undefined
  return typeof raw?.type === 'string' && LIFECYCLE_SIGNAL_TYPES.has(raw.type)
}

export function withoutLifecycleSignals<T>(outputs: T[]): T[] {
  return outputs.filter((output) => !isLifecycleSignal(output))
}

/** 取下一个非信号输出（跳过生命周期信号，保留 done 与错误语义）。 */
export async function nextBusinessOutput<T>(
  iterator: AsyncIterator<T>,
): Promise<IteratorResult<T>> {
  for (;;) {
    const result = await iterator.next()
    if (result.done || !isLifecycleSignal(result.value)) return result
  }
}
