/**
 * DSH（deepseekharness）与 Pi 原生工具名 → 既有 canonical 工具名。
 *
 * 两者暴露的工具名都是小写（`bash`/`read`/`write`/`edit`/...），而 webapp 的专用
 * 视图与摘要按 Claude canonical 名（`Bash`/`Read`/...）分支；不归一的话只会落到
 * 通用 JSON 兜底。
 *
 * 参数格式由各 runtime 自己决定（例如 `read` 在 DSH 用 `file_path`、在 Pi 用 `path`），
 * 由 tool-result-parser / tool-summary 统一兼容，不在这里改写参数。
 * `run_code` 及专有工具保留原名（`run_code` 有独立视图）。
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
