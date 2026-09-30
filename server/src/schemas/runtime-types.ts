export const MANAGED_RUNTIME_TYPES = [
  'deepseekharness',
  'pi',
  'claude',
  'codex',
  'codebuddy',
  'opencode',
  'goose',
  'kimicode',
  'mimocode',
  'qwencode',
] as const
export type ManagedRuntimeType = (typeof MANAGED_RUNTIME_TYPES)[number]
export const AGENT_RUNTIME_TYPES = MANAGED_RUNTIME_TYPES
export type AgentRuntimeType = (typeof AGENT_RUNTIME_TYPES)[number]

/**
 * Runtime 展示名的 Server 侧目录。
 *
 * 仅为**旧客户端兼容**保留：`computer/runtimeInfo` 出站仍需 `name`（旧 APK/旧 Web
 * bundle 把 name 作为必填）。新 Web 已把展示名收容到本地目录（runtime-labels.ts），
 * 不读该字段。待旧客户端淘汰后可删除。
 */
export const MANAGED_RUNTIME_NAMES: Record<ManagedRuntimeType, string> = {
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
}
