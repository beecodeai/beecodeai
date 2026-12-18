/**
 * Runtime Type → 显示名称目录（Web 端单点）。
 *
 * Runtime 展示名是纯 UI 文案，由 Web 维护；Server/Daemon 只出 type 与能力事实。
 * 新增 runtime 类型时同步补充此处与 runtime-logo.tsx 的 RUNTIME_LOGOS。
 */
export const RUNTIME_NAMES: Record<string, string> = {
  deepseekharness: 'DeepSeek Harness',
  pi: 'Pi Coding Agent',
  claude: 'Claude Code',
  codex: 'Codex',
  codebuddy: 'CodeBuddy',
  opencode: 'OpenCode',
  goose: 'Goose',
  kimicode: 'Kimi Code',
  mimocode: 'MiMo Code',
  qwencode: 'Qwen Code',
  antigravity: 'Google Antigravity',
}

/** 获取 runtime 显示名称，未知类型返回原值。 */
export function getRuntimeLabel(runtimeType: string): string {
  return RUNTIME_NAMES[runtimeType] ?? runtimeType
}
