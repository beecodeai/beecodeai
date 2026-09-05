import { randomInt } from 'node:crypto'
import { executeRuntimeVerificationScenario } from './curriculum-executor'
import type { RuntimeVerificationHost } from './host'
import { RuntimeVerificationFaultInjectionUnavailableError } from './host'
import {
  RUNTIME_VERIFICATION_SCENARIOS,
  type RuntimeVerificationCleanupEvidence,
  type RuntimeVerificationScenarioName,
  type RuntimeVerificationScenarioResult,
} from './report'

export interface RuntimeVerificationScenarioExecution {
  readonly evidence: unknown
  readonly invariantViolations: readonly string[]
  readonly cleanup: readonly RuntimeVerificationCleanupEvidence[]
}

export class RuntimeVerificationScenarioFailure extends Error {
  constructor(
    readonly cause: unknown,
    readonly execution: RuntimeVerificationScenarioExecution,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'RuntimeVerificationScenarioFailure'
  }
}

function containsUnavailable(error: unknown): boolean {
  let current: unknown = error
  for (let i = 0; i < 8 && current; i++) {
    if (current instanceof RuntimeVerificationFaultInjectionUnavailableError) return true
    current = current instanceof Error ? current.cause : undefined
  }
  return false
}

export type RuntimeVerificationScenarioExecutor = (options: {
  readonly host: RuntimeVerificationHost
  readonly name: RuntimeVerificationScenarioName
  readonly num: number
  readonly timeoutMs: number
  readonly workspace: ReturnType<RuntimeVerificationHost['createCaseWorkspace']>
}) => Promise<RuntimeVerificationScenarioExecution>

export async function runRuntimeVerificationCurriculum(options: {
  readonly host: RuntimeVerificationHost
  readonly timeoutMs?: number
  readonly createNum?: (name: RuntimeVerificationScenarioName) => number
  readonly executeScenario?: RuntimeVerificationScenarioExecutor
  readonly now?: () => number
}): Promise<{
  readonly scenarios: readonly RuntimeVerificationScenarioResult[]
  readonly invariantViolations: readonly string[]
  readonly cleanupEvidence: RuntimeVerificationCleanupEvidence
}> {
  const now = options.now ?? Date.now
  const createNum = options.createNum ?? (() => randomInt(1000, 10_000))
  const executeScenario = options.executeScenario ?? executeRuntimeVerificationScenario
  const scenarios: RuntimeVerificationScenarioResult[] = []
  const invariantViolations: string[] = []
  const cleanup: RuntimeVerificationCleanupEvidence[] = []

  for (const name of RUNTIME_VERIFICATION_SCENARIOS) {
    const num = createNum(name)
    const workspace = options.host.createCaseWorkspace(name, num)
    const started = now()
    try {
      const execution = await executeScenario({
        host: options.host,
        name,
        num,
        timeoutMs: options.timeoutMs ?? 60_000,
        workspace,
      })
      invariantViolations.push(...execution.invariantViolations)
      cleanup.push(...execution.cleanup)
      scenarios.push({
        name,
        status: 'passed',
        durationMs: Math.max(0, now() - started),
        num,
        evidence: execution.evidence,
      })
    } catch (error) {
      if (error instanceof RuntimeVerificationScenarioFailure) {
        invariantViolations.push(...error.execution.invariantViolations)
        cleanup.push(...error.execution.cleanup)
      }
      scenarios.push({
        name,
        status: containsUnavailable(error) ? 'unavailable' : 'failed',
        durationMs: Math.max(0, now() - started),
        num,
        evidence: { error: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  return { scenarios, invariantViolations, cleanupEvidence: mergeCleanupEvidence(cleanup) }
}

function mergeCleanupEvidence(
  cleanup: readonly RuntimeVerificationCleanupEvidence[],
): RuntimeVerificationCleanupEvidence {
  if (cleanup.length === 0) return { kind: 'none', queries: [], verdict: 'n/a' }
  const applicable = cleanup.filter((item) => item.verdict !== 'n/a')
  return {
    kind: cleanup.find((item) => item.kind !== 'none')?.kind ?? 'none',
    queries: cleanup.flatMap((item) => item.queries),
    verdict:
      applicable.length === 0
        ? 'n/a'
        : applicable.some((item) => item.verdict === 'residual')
          ? 'residual'
          : 'clean',
  }
}
