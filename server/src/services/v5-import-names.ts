/**
 * v5 → v6 导入的 name 生成与同表唯一化。
 *
 * v6 名称合同（#510）：name 必填、trim 后非空、同表内 COLLATE NOCASE 唯一。
 * v5 的 Provider/Repo 无 name（用 slug），Agent 的 display_name 大多为空（fallback id）。
 * 撞名时按输入顺序追加 ` 2`/` 3` 后缀消歧，改名明细进导入报告，不静默覆盖。
 */

export interface NameEntry {
  /** 源表主键（slug），仅作结果索引 */
  key: string
  /** 候选名称（未 trim） */
  proposed: string
}

export interface NameRename {
  key: string
  from: string
  to: string
}

export interface NameResolution {
  /** 源主键 → 落库 name */
  names: Map<string, string>
  /** 被消歧改名的明细（trim 后仍撞名才记录） */
  renames: NameRename[]
}

/** Agent 名称来源：display_name trim 非空用之，否则 fallback agent id。 */
export function proposedAgentName(displayName: string | null | undefined, id: string): string {
  const trimmed = (displayName ?? '').trim()
  return trimmed !== '' ? trimmed : id.trim()
}

/** trim 后大小写不敏感比较（与 SQLite COLLATE NOCASE 对英文字母的行为一致）。 */
function nocaseKey(name: string): string {
  return name.toLowerCase()
}

/** 逐个落位名称：trim、空值抛错、NOCASE 撞名追加递增数字后缀。 */
export function resolveUniqueNames(entries: NameEntry[]): NameResolution {
  const names = new Map<string, string>()
  const renames: NameRename[] = []
  const used = new Set<string>()
  for (const entry of entries) {
    const trimmed = entry.proposed.trim()
    if (trimmed === '') throw new Error(`Empty name for ${entry.key}`)
    const baseKey = nocaseKey(trimmed)
    if (!used.has(baseKey)) {
      names.set(entry.key, trimmed)
      used.add(baseKey)
      continue
    }
    let suffix = 2
    while (used.has(nocaseKey(`${trimmed} ${suffix}`))) suffix += 1
    const final = `${trimmed} ${suffix}`
    names.set(entry.key, final)
    used.add(nocaseKey(final))
    renames.push({ key: entry.key, from: trimmed, to: final })
  }
  return { names, renames }
}
