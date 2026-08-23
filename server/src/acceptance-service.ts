import type {
  AcceptanceEnvironment,
  AcceptanceProfile,
  AcceptanceRunRecord,
  AcceptanceTarget,
} from './acceptance-contract.js'
import type { AcceptanceEngine } from './acceptance-engine.js'
import { buildAcceptanceReport } from './acceptance-report.js'
import type { AcceptanceRepository } from './acceptance-repository.js'
import { RpcError } from './errors.js'

type Repository = Pick<AcceptanceRepository, 'getReportSnapshot' | 'listRuns'>
type Engine = Pick<AcceptanceEngine, 'start' | 'cancel'>
export type AcceptanceTargetValidator = (
  targets: AcceptanceTarget[],
  requestId: string,
) => Promise<{ targets: AcceptanceTarget[]; environment: AcceptanceEnvironment }>

export class AcceptanceService {
  constructor(
    private readonly repository: Repository,
    private readonly engine: Engine,
    private readonly validateTargets: AcceptanceTargetValidator,
  ) {}

  async start(
    input: { profile: AcceptanceProfile; rounds: 1 | 2; targets: AcceptanceTarget[] },
    requestId: string,
  ): Promise<AcceptanceRunRecord> {
    if (input.profile === 'quick' && input.rounds !== 1)
      throw new RpcError('InvalidParams', 'Quick acceptance runs require exactly one round')
    const validated = await this.validateTargets(input.targets, requestId)
    return this.engine.start({
      profile: input.profile,
      rounds: input.rounds,
      targets: validated.targets,
      environment: validated.environment,
    })
  }

  async status(runId: number) {
    const snapshot = await this.repository.getReportSnapshot(runId)
    if (!snapshot) throw new RpcError('ObjectNotFound', 'Acceptance run not found')
    return snapshot
  }

  cancel(runId: number) {
    return this.engine.cancel(runId)
  }

  async getReport(runId: number) {
    return buildAcceptanceReport(await this.status(runId))
  }

  async listRuns(limit?: number, before?: { createdAt: number; id: number }) {
    return { items: await this.repository.listRuns(limit, before) }
  }
}
