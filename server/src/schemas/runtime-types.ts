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
