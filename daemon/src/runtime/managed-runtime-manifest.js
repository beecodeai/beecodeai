// @ts-check
/**
 * Static metadata shared by Daemon and managed Runtime Workers.
 *
 * Keep this module data-only: it must not import Runtime SDKs, Worker adapters,
 * or process-local handlers. Those live in exhaustive maps keyed by
 * ManagedRuntimeType at their respective process boundaries.
 */
export const MANAGED_RUNTIME_MANIFEST = /** @type {const} */ ({
  claude: {
    deliveryLevel: 'required',
    included: true,
    execution: 'externalProduct',
    command: 'claude',
    name: 'Claude Code',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'claude',
        remediation: 'Install Claude Code and sign in',
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/claude/worker-adapter.js',
    },
  },
  codex: {
    deliveryLevel: 'required',
    included: true,
    execution: 'externalProduct',
    command: 'codex',
    name: 'Codex',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'codex',
        remediation: 'npm install --global @openai/codex',
      },
      providerProfile: 'openaiResponses',
      compiledAdapter: 'runtime/codex/worker-adapter.js',
    },
  },
  opencode: {
    deliveryLevel: 'bestEffort',
    included: true,
    execution: 'externalProduct',
    command: 'opencode',
    name: 'OpenCode',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'opencode',
        remediation: 'curl -fsSL https://opencode.ai/install | bash',
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/opencode/worker-adapter.js',
    },
  },
  codebuddy: {
    deliveryLevel: 'bestEffort',
    included: true,
    execution: 'embedded',
    name: 'CodeBuddy',
    supportsBuiltinModels: true,
    staticUnavailableReason:
      'CodeBuddy SDK requires external CLI assets that are not available in the single-file build',
    acceptance: {
      probe: {
        kind: 'package',
        packageName: '@tencent-ai/agent-sdk',
        remediation: 'npm ci',
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/codebuddy/worker-adapter.js',
    },
  },
  goose: {
    deliveryLevel: 'required',
    included: true,
    execution: 'externalProduct',
    command: 'goose',
    name: 'Goose',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'goose',
        remediation:
          'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/goose/worker-adapter.js',
    },
  },
  mimocode: {
    deliveryLevel: 'bestEffort',
    included: true,
    execution: 'externalProduct',
    command: 'mimo',
    name: 'MiMo Code',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'mimo',
        remediation: 'npm install --global @mimo-ai/cli',
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/mimo/worker-adapter.js',
    },
  },
  qwencode: {
    deliveryLevel: 'bestEffort',
    included: true,
    execution: 'embedded',
    name: 'Qwen Code',
    supportsBuiltinModels: false,
    staticUnavailableReason:
      'Qwen Code SDK requires external CLI assets that are not available in the single-file build',
    acceptance: {
      probe: {
        kind: 'package',
        packageName: '@qwen-code/sdk',
        remediation: 'npm ci',
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/qwencode/worker-adapter.js',
    },
  },
  kimicode: {
    deliveryLevel: 'bestEffort',
    included: true,
    execution: 'embedded',
    name: 'Kimi Code',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'package',
        packageName: '@botiverse/kimi-code-sdk',
        remediation: 'npm ci',
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/kimicode/worker-adapter.js',
    },
  },
  pi: {
    deliveryLevel: 'bestEffort',
    included: true,
    execution: 'embedded',
    name: 'Pi',
    supportsBuiltinModels: false,
    acceptance: {
      probe: {
        kind: 'package',
        packageName: '@earendil-works/pi-coding-agent',
        remediation: 'npm ci',
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/pi/worker-adapter.js',
    },
  },
})

/** @typedef {keyof typeof MANAGED_RUNTIME_MANIFEST} ManagedRuntimeType */

/** @type {ManagedRuntimeType[]} */
export const MANAGED_RUNTIME_TYPES = /** @type {ManagedRuntimeType[]} */ (
  Object.keys(MANAGED_RUNTIME_MANIFEST)
)

/** Runtime products that must pass the production acceptance matrix. */
export const REQUIRED_MANAGED_RUNTIME_TYPES = /** @type {ManagedRuntimeType[]} */ (
  MANAGED_RUNTIME_TYPES.filter(
    (runtimeType) => MANAGED_RUNTIME_MANIFEST[runtimeType].deliveryLevel === 'required',
  )
)

/** @param {string} runtimeType @returns {runtimeType is ManagedRuntimeType} */
export function isManagedRuntimeType(runtimeType) {
  return Object.hasOwn(MANAGED_RUNTIME_MANIFEST, runtimeType)
}

/** @param {string} runtimeType @returns {asserts runtimeType is ManagedRuntimeType} */
export function assertManagedRuntimeType(runtimeType) {
  if (!isManagedRuntimeType(runtimeType)) {
    throw new Error(`Unsupported managed runtime type: "${runtimeType}"`)
  }
}
