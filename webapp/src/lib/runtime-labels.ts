/**
 * Runtime Type → 显示名称映射表
 *
 * daemon RUNTIME_TYPES 的前端镜像，所有 Agent/会话页面统一引用此映射。
 * 未知 runtime fallback 为 runtime_type 原值。
 */

export const RUNTIME_LABEL_MAP: Record<string, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  codebuddy: 'CodeBuddy',
  goose: 'Goose',
  mimocode: 'MiMo Code',
  qwencode: 'Qwen Code',
  kimicode: 'Kimi Code',
}

/** 获取 runtime 显示名称，未知类型返回原值 */
export function getRuntimeLabel(runtimeType: string): string {
  return RUNTIME_LABEL_MAP[runtimeType] || runtimeType
}
