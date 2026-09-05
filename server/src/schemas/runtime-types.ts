export const MANAGED_RUNTIME_TYPES = [
  'claude',
  'codex',
  'opencode',
  'codebuddy',
  'goose',
  'mimocode',
  'qwencode',
  'kimicode',
  'deepseekharness',
  'pi',
] as const
export type ManagedRuntimeType = (typeof MANAGED_RUNTIME_TYPES)[number]
export const AGENT_RUNTIME_TYPES = MANAGED_RUNTIME_TYPES
export type AgentRuntimeType = (typeof AGENT_RUNTIME_TYPES)[number]
