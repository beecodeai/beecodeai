/**
 * Stable error codes for the BeeCodeAI DSH application surface (S).
 *
 * The numeric values are also embedded in the materialized plugin source
 * (`app-plugin.ts`). Keep both sides in sync: the daemon classifies a failed
 * `session/resume` by code, never by message text.
 */
export const DEEPSEEK_HARNESS_RPC_ERROR = {
  CAPABILITY_MISSING: -32010,
  RESUME_NOT_FOUND: -32011,
  RESUME_CORRUPT: -32012,
  RESUME_INCOMPATIBLE: -32013,
  NOT_INITIALIZED: -32014,
  UNKNOWN_SESSION: -32015,
  UNKNOWN_METHOD: -32601,
  INTERNAL: -32000,
} as const

export class DeepSeekHarnessRpcError extends Error {
  readonly code: number
  readonly data: unknown

  constructor(code: number, message: string, data?: unknown) {
    super(message)
    this.name = 'DeepSeekHarnessRpcError'
    this.code = code
    this.data = data
  }
}

export class DeepSeekHarnessCapabilityError extends Error {
  readonly missing: readonly string[]

  constructor(missing: readonly string[]) {
    super(`DeepSeek Harness plugin is missing required capabilities: ${missing.join(', ')}`)
    this.name = 'DeepSeekHarnessCapabilityError'
    this.missing = missing
  }
}
