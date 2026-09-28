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
 * Runtime 展示名的唯一手写源（Server 侧）。
 *
 * daemon 自 2026-09-28 起不再维护 name（只出 type 与设备事实）；Server 用本目录
 * 为 agent/list|get 的 runtimeName 与 computer/runtimeInfo 的 name 补齐。
 * 覆盖全部 MANAGED_RUNTIME_TYPES。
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
