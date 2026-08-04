/**
 * Static metadata shared by Daemon and managed Runtime Workers.
 *
 * Keep this module data-only: it must not import Runtime SDKs, Worker adapters,
 * or process-local handlers. Those live in exhaustive maps keyed by
 * ManagedRuntimeType at their respective process boundaries.
 */
export const MANAGED_RUNTIME_MANIFEST = {
  claude: { name: 'Claude Code', supportsBuiltinModels: false },
  codex: { name: 'Codex', supportsBuiltinModels: false },
  opencode: { name: 'OpenCode', supportsBuiltinModels: false },
  codebuddy: { name: 'CodeBuddy', supportsBuiltinModels: true },
  goose: { name: 'Goose', supportsBuiltinModels: false },
  mimocode: { name: 'MiMo Code', supportsBuiltinModels: false },
  qwencode: { name: 'Qwen Code', supportsBuiltinModels: false },
  kimicode: { name: 'Kimi Code', supportsBuiltinModels: false },
  pi: { name: 'Pi', supportsBuiltinModels: false },
} as const

export type ManagedRuntimeType = keyof typeof MANAGED_RUNTIME_MANIFEST

export const MANAGED_RUNTIME_TYPES = Object.keys(MANAGED_RUNTIME_MANIFEST) as ManagedRuntimeType[]

export function isManagedRuntimeType(runtimeType: string): runtimeType is ManagedRuntimeType {
  return Object.hasOwn(MANAGED_RUNTIME_MANIFEST, runtimeType)
}

export function assertManagedRuntimeType(
  runtimeType: string,
): asserts runtimeType is ManagedRuntimeType {
  if (!isManagedRuntimeType(runtimeType)) {
    throw new Error(`Unsupported managed runtime type: "${runtimeType}"`)
  }
}
