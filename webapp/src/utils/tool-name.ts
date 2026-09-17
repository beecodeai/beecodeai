/**
 * DSH（deepseekharness）原生工具名 → 既有 canonical 工具名。
 *
 * DSH 暴露的工具名是小写（`bash`/`read`/`write`/`edit`/...），而 webapp 的专用
 * 视图与摘要按 Claude canonical 名（`Bash`/`Read`/...）分支；不归一的话 DSH 工具
 * 只会落到通用 JSON 兜底。
 *
 * 只映射「现有视图/摘要能正确消费」的工具：其输入字段与 canonical 工具一致。
 * `run_code` 及 DSH 专有工具保留原名（`run_code` 有独立视图）。
 */
const DSH_TOOL_ALIASES: Record<string, string> = {
  bash: 'Bash',
  read: 'Read',
  write: 'Write',
  edit: 'Edit',
  grep: 'Grep',
  glob: 'Glob',
  web_fetch: 'WebFetch',
  web_search: 'WebSearch',
}

/** 把 DSH 原生工具名映射为 canonical 名；未知名原样返回（对 canonical 名幂等）。 */
export function canonicalToolName(name: string): string {
  return DSH_TOOL_ALIASES[name] ?? name
}
