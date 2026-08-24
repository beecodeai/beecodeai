import { randomUUID } from 'node:crypto'
import type { JSONType } from 'zod'
import type {
  AcceptanceCaseRecord,
  AcceptanceRunRecord,
  AcceptanceTarget,
} from './acceptance-contract.js'
import type { AcceptanceRunDriver } from './acceptance-engine.js'
import type { AcceptanceRepository } from './acceptance-repository.js'
import { acceptanceScenarioPrompt } from './acceptance-runtime-prompts.js'

type Repository = Pick<AcceptanceRepository, 'createTargetCase' | 'startCase' | 'finishCase'>

const quickScenarios = [
  'kickoff',
  'follow-up-and-tool',
  'interrupt-and-continue',
  'close-and-cleanup',
] as const

export interface RuntimeSuiteScenarioExecutor {
  run(input: {
    run: AcceptanceRunRecord
    acceptanceCase: AcceptanceCaseRecord
    target: AcceptanceTarget
    nonce: string
    signal: AbortSignal
  }): Promise<JSONType>
  cleanupRun(run: AcceptanceRunRecord, signal: AbortSignal): Promise<void>
}

export class RuntimeSuiteDriver implements AcceptanceRunDriver {
  constructor(
    private readonly repository: Repository,
    private readonly executor: RuntimeSuiteScenarioExecutor,
    options: { nonce?: () => string; now?: () => number } = {},
  ) {
    this.nonce = options.nonce ?? randomUUID
    this.now = options.now ?? Date.now
  }

  private readonly nonce: () => string
  private readonly now: () => number

  async execute(run: AcceptanceRunRecord, signal: AbortSignal): Promise<void> {
    if (run.profile !== 'quick') throw new Error('FullAcceptanceProfileNotImplemented')
    for (let targetIndex = 0; targetIndex < run.targets.length; targetIndex++) {
      const target = run.targets[targetIndex]
      if (!target) throw new Error('AcceptanceTargetMissing')
      for (const scenario of quickScenarios) {
        signal.throwIfAborted()
        const nonce = this.nonce()
        const acceptanceCase = await this.repository.createTargetCase({
          runId: run.id,
          targetIndex,
          round: 1,
          scenario,
          prompt: acceptanceScenarioPrompt(scenario, nonce),
          now: this.now(),
        })
        if (acceptanceCase.status === 'passed' || acceptanceCase.status === 'failed') continue
        const running =
          acceptanceCase.status === 'running'
            ? acceptanceCase
            : await this.repository.startCase(run.id, acceptanceCase.id, this.now())
        if (!running) return
        try {
          const evidence = await this.executor.run({
            run,
            acceptanceCase: running,
            target,
            nonce,
            signal,
          })
          await this.repository.finishCase({
            runId: run.id,
            caseId: running.id,
            status: 'passed',
            evidence,
            now: this.now(),
          })
        } catch (error) {
          if (signal.aborted) throw error
          await this.repository.finishCase({
            runId: run.id,
            caseId: running.id,
            status: 'failed',
            error: {
              code: 'AcceptanceCaseFailed',
              message: error instanceof Error ? error.message : 'Acceptance case failed',
            },
            now: this.now(),
          })
        }
      }
    }
  }

  cleanup(run: AcceptanceRunRecord, signal: AbortSignal): Promise<void> {
    return this.executor.cleanupRun(run, signal)
  }
}
