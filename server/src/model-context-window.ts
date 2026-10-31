/**
 * 模型名后缀 → 上下文窗口。
 *
 * `[1m]` / `[700k]` / `[1.5m]` 是用户配置的窗口声明；规则与 daemon 的
 * parseModelWithContextWindow 保持一致（k=1000、m=1,000,000、仅末尾、大小写不敏感）。
 * 这里只解析窗口，不改模型名——展示仍用原 id（含后缀）。
 */
const MODEL_SUFFIX_RE = /\[([\d.]+)([km])\]$/i
const MULTIPLIERS: Record<string, number> = { k: 1_000, m: 1_000_000 }

/** 解析模型名末尾的窗口声明；未声明或非法后缀返回 null。 */
export function parseModelContextWindow(raw: string): number | null {
  const match = raw.match(MODEL_SUFFIX_RE)
  if (!match) return null
  const value = Number.parseFloat(match[1] ?? '')
  const multiplier = MULTIPLIERS[(match[2] ?? '').toLowerCase()]
  if (!multiplier || !Number.isFinite(value)) return null
  const tokens = Math.round(value * multiplier)
  return tokens > 0 ? tokens : null
}

/** Provider models 投影：保留原 id，附带解析后的窗口。 */
export function providerModelsWithContextWindow(
  models: ReadonlyArray<{ id: string }>,
): Array<{ id: string; contextWindow: number | null }> {
  return models.map((model) => ({
    id: model.id,
    contextWindow: parseModelContextWindow(model.id),
  }))
}
