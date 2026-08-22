import {
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from '../../runtime/managed-runtime-manifest'

export const LIFECYCLE_SCENARIOS = [
  'startup',
  'firstTurn',
  'multiTurn',
  'toolCall',
  'interrupt',
  'lazyResume',
  'close',
  'workerCrash',
  'daemonCrash',
  'zeroResidual',
] as const

export type LifecycleScenario = (typeof LIFECYCLE_SCENARIOS)[number]
export type LifecycleMatrix = Record<LifecycleScenario, true>
export type LifecycleEvidence = Record<LifecycleScenario, boolean>

export interface RuntimeLifecycleResult {
  runtimeType: ManagedRuntimeType
  lifecycle: LifecycleEvidence
}

export function assertLifecycleEvidence(value: unknown): LifecycleEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Lifecycle evidence must be an object')
  const record = value as Record<string, unknown>
  const expected = new Set<string>(LIFECYCLE_SCENARIOS)
  for (const key of Object.keys(record)) {
    if (!expected.has(key)) throw new Error(`Unknown lifecycle scenario: ${key}`)
    if (typeof record[key] !== 'boolean')
      throw new Error(`Lifecycle scenario must be boolean: ${key}`)
  }
  for (const scenario of LIFECYCLE_SCENARIOS) {
    if (!(scenario in record)) throw new Error(`Missing lifecycle scenario: ${scenario}`)
  }
  return value as LifecycleEvidence
}

export function assertLifecycleMatrix(value: unknown): LifecycleMatrix {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Lifecycle matrix must be an object')

  const record = value as Record<string, unknown>
  const expected = new Set<string>(LIFECYCLE_SCENARIOS)
  for (const key of Object.keys(record)) {
    if (!expected.has(key)) throw new Error(`Unknown lifecycle scenario: ${key}`)
  }
  for (const scenario of LIFECYCLE_SCENARIOS) {
    if (record[scenario] !== true)
      throw new Error(`Lifecycle scenario was not verified: ${scenario}`)
  }
  return value as LifecycleMatrix
}

export function assertRuntimeLifecycleResults(
  value: unknown,
  expectedRuntimeTypes: readonly ManagedRuntimeType[] = MANAGED_RUNTIME_TYPES,
): RuntimeLifecycleResult[] {
  if (!Array.isArray(value)) throw new Error('Runtime lifecycle results must be an array')
  if (value.length !== expectedRuntimeTypes.length)
    throw new Error(
      `Runtime lifecycle results must contain exactly ${expectedRuntimeTypes.length} runtimes`,
    )

  const expected = new Set<string>(expectedRuntimeTypes)
  const seen = new Set<string>()
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item))
      throw new Error('Runtime lifecycle result must be an object')
    const result = item as Record<string, unknown>
    if (typeof result.runtimeType !== 'string' || !expected.has(result.runtimeType))
      throw new Error(`Unknown runtime lifecycle result: ${String(result.runtimeType)}`)
    if (seen.has(result.runtimeType))
      throw new Error(`Duplicate runtime lifecycle result: ${result.runtimeType}`)
    seen.add(result.runtimeType)
    const lifecycle = assertLifecycleEvidence(result.lifecycle)
    if (Object.values(lifecycle).every((verified) => verified !== true))
      throw new Error(`Runtime lifecycle result has no verified scenarios: ${result.runtimeType}`)
  }
  for (const runtimeType of expectedRuntimeTypes) {
    if (!seen.has(runtimeType)) throw new Error(`Missing runtime lifecycle result: ${runtimeType}`)
  }
  return value as RuntimeLifecycleResult[]
}

export function assertCompleteRuntimeLifecycleResults(
  value: unknown,
  expectedRuntimeTypes: readonly ManagedRuntimeType[] = MANAGED_RUNTIME_TYPES,
): Array<{ runtimeType: ManagedRuntimeType; lifecycle: LifecycleMatrix }> {
  const results = assertRuntimeLifecycleResults(value, expectedRuntimeTypes)
  return results.map((result) => ({
    runtimeType: result.runtimeType,
    lifecycle: assertLifecycleMatrix(result.lifecycle),
  }))
}
