import type { ManagedRuntimeType } from '../managed-runtime-manifest'
import type { RuntimeVerificationProviderIdentity } from './provider-config'

export const RUNTIME_VERIFICATION_CURRICULUM_VERSION = 'runtime-adapter-v6'

export const RUNTIME_VERIFICATION_SCENARIOS = [
  'open-first-turn',
  'tool-call-contract',
  'steer-active-turn',
  'interrupt-contract',
  'resume-contract',
  'close-contract',
] as const

export type RuntimeVerificationScenarioName = (typeof RUNTIME_VERIFICATION_SCENARIOS)[number]

export type RuntimeVerificationDaemonIdentity =
  | { readonly kind: 'build'; readonly buildId: string; readonly gitSha: string }
  | { readonly kind: 'source'; readonly gitSha: string; readonly dirty: boolean }

export interface RuntimeVerificationTarget {
  readonly daemon: RuntimeVerificationDaemonIdentity
  readonly platform: NodeJS.Platform
  readonly arch: string
  readonly runtimeType: ManagedRuntimeType
  readonly runtimeVersion: string | null
  readonly provider: RuntimeVerificationProviderIdentity
}

export interface RuntimeVerificationScenarioResult {
  readonly name: RuntimeVerificationScenarioName
  readonly status: 'passed' | 'failed' | 'unavailable'
  readonly durationMs: number
  readonly num: number
  readonly evidence: unknown
}

export interface RuntimeVerificationCleanupEvidence {
  readonly kind: 'cgroup' | 'pgid' | 'windows-process' | 'none'
  readonly queries: ReadonlyArray<{ readonly what: string; readonly result: unknown }>
  readonly verdict: 'clean' | 'residual' | 'n/a'
}

export interface RuntimeVerificationReport {
  readonly target: RuntimeVerificationTarget
  readonly curriculum: { readonly version: string }
  readonly startedAt: string
  readonly finishedAt: string
  readonly scenarios: readonly RuntimeVerificationScenarioResult[]
  readonly invariantViolations: readonly string[]
  readonly cleanupEvidence: RuntimeVerificationCleanupEvidence
  readonly summary: RuntimeVerificationSummary
}

export interface RuntimeVerificationSummary {
  readonly passed: number
  readonly failed: number
  readonly unavailable: number
  readonly total: number
}

export function summarizeScenarios(
  scenarios: ReadonlyArray<{ readonly status: 'passed' | 'failed' | 'unavailable' }>,
): RuntimeVerificationSummary {
  const passed = scenarios.filter((scenario) => scenario.status === 'passed').length
  const failed = scenarios.filter((scenario) => scenario.status === 'failed').length
  const unavailable = scenarios.filter((scenario) => scenario.status === 'unavailable').length
  return { passed, failed, unavailable, total: scenarios.length }
}

function replaceSecrets(value: string, secrets: readonly string[]): string {
  return secrets.reduce((current, secret) => current.replaceAll(secret, '[REDACTED]'), value)
}

export function redactProviderEnvValues(
  value: unknown,
  providerEnv: Readonly<Record<string, string>>,
): unknown {
  const secrets = [
    ...new Set(Object.values(providerEnv).filter((secret) => secret.length > 0)),
  ].sort((left, right) => right.length - left.length)

  const visit = (current: unknown): unknown => {
    if (typeof current === 'string') return replaceSecrets(current, secrets)
    if (Array.isArray(current)) return current.map(visit)
    if (!current || typeof current !== 'object') return current
    return Object.fromEntries(
      Object.entries(current).map(([key, nested]) => [replaceSecrets(key, secrets), visit(nested)]),
    )
  }

  return visit(value)
}
