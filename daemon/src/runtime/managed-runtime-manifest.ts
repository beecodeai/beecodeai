/**
 * Static metadata shared by Daemon and managed Runtime Workers.
 *
 * Keep this module data-only: it must not import Runtime SDKs, Worker adapters,
 * or process-local handlers. Those live in exhaustive maps keyed by
 * ManagedRuntimeType at their respective process boundaries.
 */
export const MANAGED_RUNTIME_MANIFEST = {
  claude: {
    name: 'Claude Code',
    supportsBuiltinModels: false,
    acceptance: {
      probe: { kind: 'package', packageName: '@anthropic-ai/claude-agent-sdk' },
      providerProfile: 'anthropic',
    },
  },
  codex: {
    name: 'Codex',
    supportsBuiltinModels: false,
    acceptance: {
      probe: { kind: 'executable', command: 'codex' },
      providerProfile: 'openaiResponses',
    },
  },
  opencode: {
    name: 'OpenCode',
    supportsBuiltinModels: false,
    acceptance: {
      probe: { kind: 'executable', command: 'opencode' },
      providerProfile: 'openai',
    },
  },
  codebuddy: {
    name: 'CodeBuddy',
    supportsBuiltinModels: true,
    acceptance: {
      probe: { kind: 'package', packageName: '@tencent-ai/agent-sdk' },
      providerProfile: 'openai',
    },
  },
  goose: {
    name: 'Goose',
    supportsBuiltinModels: false,
    acceptance: {
      probe: { kind: 'executable', command: 'goose' },
      providerProfile: 'anthropic',
    },
  },
  mimocode: {
    name: 'MiMo Code',
    supportsBuiltinModels: false,
    acceptance: {
      probe: { kind: 'executable', command: 'mimo' },
      providerProfile: 'openai',
    },
  },
  qwencode: {
    name: 'Qwen Code',
    supportsBuiltinModels: false,
    acceptance: {
      probe: { kind: 'package', packageName: '@qwen-code/sdk' },
      providerProfile: 'anthropic',
    },
  },
  kimicode: {
    name: 'Kimi Code',
    supportsBuiltinModels: false,
    acceptance: {
      probe: { kind: 'package', packageName: '@botiverse/kimi-code-sdk' },
      providerProfile: 'anthropic',
    },
  },
  pi: {
    name: 'Pi',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'packageExecutable',
        packageName: '@earendil-works/pi-coding-agent',
        relativeExecutable: 'dist/cli.js',
      },
      providerProfile: 'openai',
    },
  },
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
