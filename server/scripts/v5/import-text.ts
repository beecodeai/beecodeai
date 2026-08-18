/**
 * v5 → v6 导入的文本与 JSON ID 重写。
 *
 * mention 重写（提案 #518 §3.4）：`mention://task|agent|repo|credential/{旧ID}` 在映射表内
 * 才重写为新数字 ID；死引用、保留别名（boss）、未知 host、占位符原样保留（v6 解析器
 * 对非数字 ID 静默忽略，读取安全）。链接显示文本与 attachment:// 引用不动。
 *
 * JSON ID 数组重写：值域应全覆盖的数组（agent/repo/task 引用等）遇未知值抛错暴露数据
 * 异常；死项已拍板剔除的数组（credentialIds）按 onUnmapped='drop' 剔除并报告。
 */

export interface V5MentionMaps {
  agents: Map<string, number>
  tasks: Map<string, number>
  repos: Map<string, number>
  credentials: Map<string, number>
}

const MENTION_RE = /mention:\/\/(task|agent|repo|credential)\/([A-Za-z0-9_-]+)/g

export interface MentionRewriteResult {
  text: string
  /** 命中映射表被重写的次数 */
  rewritten: number
  /** 文本中四类中心实体 mention 的总匹配数（含未命中保留的死引用） */
  matched: number
}

/** 重写文本中的中心实体 mention 为数字 ID；映射表外的一律保留原样。 */
export function rewriteMentions(text: string, maps: V5MentionMaps): MentionRewriteResult {
  let rewritten = 0
  let matched = 0
  const result = text.replace(MENTION_RE, (match, host: string, id: string) => {
    matched += 1
    const map =
      host === 'task'
        ? maps.tasks
        : host === 'agent'
          ? maps.agents
          : host === 'repo'
            ? maps.repos
            : maps.credentials
    const numeric = map.get(id)
    if (numeric === undefined) return match
    rewritten += 1
    return `mention://${host}/${numeric}`
  })
  return { text: result, rewritten, matched }
}

export interface IdArrayRewriteResult {
  json: string
  dropped: string[]
}

export interface IdArrayRewriteOptions {
  /** 报错/报告用字段标签 */
  label: string
  /** throw：未知值抛错（数据异常暴露）；drop：剔除并记录（已拍板的死项场景） */
  onUnmapped: 'throw' | 'drop'
}

/** 把 v5 字符串 ID JSON 数组重写为数字数组。 */
export function rewriteIdArray(
  value: string,
  map: Map<string, number>,
  options: IdArrayRewriteOptions,
): IdArrayRewriteResult {
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed)) throw new Error(`${options.label} is not a JSON array: ${value}`)
  const mapped: number[] = []
  const dropped: string[] = []
  for (const item of parsed) {
    const id = String(item)
    const numeric = map.get(id)
    if (numeric !== undefined) mapped.push(numeric)
    else if (options.onUnmapped === 'throw')
      throw new Error(`${options.label} contains unmapped id: ${id}`)
    else dropped.push(id)
  }
  return { json: JSON.stringify(mapped), dropped }
}

export interface AgentChangesRewriteResult {
  changes: Array<Record<string, unknown>>
  dropped: number
}

const AGENT_REF_KEYS = ['agentId', 'fromAgentId', 'toAgentId'] as const

/**
 * 重写 agents_updated 事件 agentChanges（camelCase，由 buildAgentChanges 转换）中的 agent 引用。
 * 引用已删除 agent 的条目整条剔除（Boss 拍板：删无效数据）。
 */
export function rewriteAgentChanges(
  changes: Array<Record<string, unknown>>,
  agentMap: Map<string, number>,
): AgentChangesRewriteResult {
  const kept: Array<Record<string, unknown>> = []
  let dropped = 0
  for (const change of changes) {
    const next: Record<string, unknown> = { ...change }
    let alive = true
    for (const key of AGENT_REF_KEYS) {
      const value = next[key]
      if (value === undefined || value === null) continue
      const numeric = agentMap.get(String(value))
      if (numeric === undefined) {
        alive = false
        break
      }
      next[key] = numeric
    }
    if (alive) kept.push(next)
    else dropped += 1
  }
  return { changes: kept, dropped }
}
