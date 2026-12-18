// @ts-check
import { remediationFor } from './engine-install-catalog.js'

/**
 * Static metadata shared by Daemon and managed Runtime Workers.
 *
 * Keep this module data-only: it must not import Runtime SDKs, Worker adapters,
 * or process-local handlers. Those live in exhaustive maps keyed by
 * ManagedRuntimeType at their respective process boundaries.
 *
 * Key order is the canonical user-facing Runtime order (Agent runtime picker,
 * computer runtime list). Display names live on the Server side.
 */
export const MANAGED_RUNTIME_MANIFEST = /** @type {const} */ ({
  deepseekharness: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'dsh',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'dsh',
        remediation: remediationFor('deepseekharness'),
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/deepseekharness/worker-adapter.js',
    },
  },
  pi: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'pi',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'pi',
        remediation: remediationFor('pi'),
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/pi/worker-adapter.js',
    },
  },
  claude: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'claude',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'claude',
        remediation: remediationFor('claude'),
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/claude/worker-adapter.js',
    },
  },
  codex: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'codex',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'codex',
        remediation: remediationFor('codex'),
      },
      providerProfile: 'openaiResponses',
      compiledAdapter: 'runtime/codex/worker-adapter.js',
    },
  },
  codebuddy: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'codebuddy',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'codebuddy',
        remediation: remediationFor('codebuddy'),
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/codebuddy/worker-adapter.js',
    },
  },
  opencode: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'opencode',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'opencode',
        remediation: remediationFor('opencode'),
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/opencode/worker-adapter.js',
    },
  },
  goose: {
    deliveryLevel: 'required',
    midTurnInput: 'queue',
    included: true,
    execution: 'externalProduct',
    command: 'goose',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'goose',
        remediation: remediationFor('goose'),
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/goose/worker-adapter.js',
    },
  },
  kimicode: {
    deliveryLevel: 'required',
    midTurnInput: 'queue',
    included: true,
    execution: 'externalProduct',
    command: 'kimi',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'kimi',
        remediation: remediationFor('kimicode'),
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/kimicode/worker-adapter.js',
    },
  },
  mimocode: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'mimo',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'mimo',
        remediation: remediationFor('mimocode'),
      },
      providerProfile: 'openai',
      compiledAdapter: 'runtime/mimo/worker-adapter.js',
    },
  },
  qwencode: {
    deliveryLevel: 'required',
    midTurnInput: 'queue',
    included: true,
    execution: 'externalProduct',
    command: 'qwen',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'qwen',
        remediation: remediationFor('qwencode'),
      },
      providerProfile: 'anthropic',
      compiledAdapter: 'runtime/qwencode/worker-adapter.js',
    },
  },
  antigravity: {
    deliveryLevel: 'required',
    midTurnInput: 'steer',
    included: true,
    execution: 'externalProduct',
    command: 'agy',
    supportsBuiltinModels: true,
    acceptance: {
      probe: {
        kind: 'executable',
        command: 'agy',
        remediation: remediationFor('antigravity'),
      },
      providerProfile: 'gemini',
      compiledAdapter: 'runtime/antigravity/worker-adapter.js',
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
