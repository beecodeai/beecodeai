import { and, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import {
  type AcceptanceCaseFinish,
  AcceptanceCaseFinishSchema,
  type AcceptanceCaseRecord,
  AcceptanceCaseRecordSchema,
  type AcceptanceComputerCaseCreate,
  AcceptanceComputerCaseCreateSchema,
  type AcceptanceError,
  AcceptanceErrorSchema,
  type AcceptanceRunRecord,
  type AcceptanceTargetCaseCreate,
  AcceptanceTargetCaseCreateSchema,
} from './acceptance-contract.js'
import { acceptanceRunRecord, findAcceptanceRunForUpdate } from './acceptance-repository-shared.js'
import type { ServerOrm } from './db/database.js'
import { acceptanceCases, acceptanceRuns } from './db/schema.js'

function caseRecord(row: typeof acceptanceCases.$inferSelect): AcceptanceCaseRecord {
  return AcceptanceCaseRecordSchema.parse(row)
}

export class AcceptanceCaseRepository {
  constructor(protected readonly db: ServerOrm) {}

  async createTargetCase(raw: AcceptanceTargetCaseCreate): Promise<AcceptanceCaseRecord> {
    const input = AcceptanceTargetCaseCreateSchema.parse(raw)
    return this.db.transaction(async (tx) => {
      const run = await findAcceptanceRunForUpdate(tx, input.runId)
      if (!run) throw new Error('Acceptance run not found')
      if (run.status !== 'running') throw new Error('Acceptance run is not running')
      if (!run.targets[input.targetIndex])
        throw new Error('Acceptance target index is out of range')
      if (input.round > run.rounds) throw new Error('Acceptance case round is out of range')
      if (
        run.profile === 'quick' &&
        ['worker-crash-recovery', 'daemon-crash-and-resume'].includes(input.scenario)
      )
        throw new Error('Full acceptance scenario cannot be added to a quick run')
      await tx
        .insert(acceptanceCases)
        .values({
          runId: input.runId,
          scope: 'target',
          scenario: input.scenario,
          status: 'queued',
          targetIndex: input.targetIndex,
          round: input.round,
          prompt: input.prompt,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .onConflictDoNothing()
      const [row] = await tx
        .select()
        .from(acceptanceCases)
        .where(
          and(
            eq(acceptanceCases.runId, input.runId),
            eq(acceptanceCases.scope, 'target'),
            eq(acceptanceCases.targetIndex, input.targetIndex),
            eq(acceptanceCases.round, input.round),
            eq(acceptanceCases.scenario, input.scenario),
          ),
        )
        .limit(1)
      if (!row) throw new Error('Acceptance target case ensure returned no row')
      if (row.prompt !== input.prompt) throw new Error('Acceptance target case key changed prompt')
      return caseRecord(row)
    })
  }

  async createComputerCase(raw: AcceptanceComputerCaseCreate): Promise<AcceptanceCaseRecord> {
    const input = AcceptanceComputerCaseCreateSchema.parse(raw)
    return this.db.transaction(async (tx) => {
      const run = await findAcceptanceRunForUpdate(tx, input.runId)
      if (!run) throw new Error('Acceptance run not found')
      if (run.status !== 'running') throw new Error('Acceptance run is not running')
      const representative = run.targets[input.representativeTargetIndex]
      if (!representative || representative.computerId !== input.computerId)
        throw new Error('Acceptance representative target does not belong to the computer')
      if (run.profile !== 'full') throw new Error('Computer acceptance case requires a full run')
      await tx
        .insert(acceptanceCases)
        .values({
          runId: input.runId,
          scope: 'computer',
          scenario: input.scenario,
          status: 'queued',
          computerId: input.computerId,
          representativeTargetIndex: input.representativeTargetIndex,
          prompt: input.prompt,
          createdAt: input.now,
          updatedAt: input.now,
        })
        .onConflictDoNothing()
      const [row] = await tx
        .select()
        .from(acceptanceCases)
        .where(
          and(
            eq(acceptanceCases.runId, input.runId),
            eq(acceptanceCases.scope, 'computer'),
            eq(acceptanceCases.computerId, input.computerId),
            eq(acceptanceCases.scenario, input.scenario),
          ),
        )
        .limit(1)
      if (!row) throw new Error('Acceptance computer case ensure returned no row')
      if (
        row.prompt !== input.prompt ||
        row.representativeTargetIndex !== input.representativeTargetIndex
      )
        throw new Error('Acceptance computer case key changed definition')
      return caseRecord(row)
    })
  }

  async listCases(runId: number): Promise<AcceptanceCaseRecord[]> {
    const rows = await this.db
      .select()
      .from(acceptanceCases)
      .where(eq(acceptanceCases.runId, runId))
      .orderBy(acceptanceCases.id)
    return rows.map(caseRecord)
  }

  async getReportSnapshot(
    runId: number,
  ): Promise<{ run: AcceptanceRunRecord; cases: AcceptanceCaseRecord[] } | null> {
    return this.db.transaction(async (tx) => {
      const [run] = await tx
        .select()
        .from(acceptanceRuns)
        .where(eq(acceptanceRuns.id, runId))
        .for('share')
      if (!run) return null
      const cases = await tx
        .select()
        .from(acceptanceCases)
        .where(eq(acceptanceCases.runId, runId))
        .orderBy(acceptanceCases.id)
      return { run: acceptanceRunRecord(run), cases: cases.map(caseRecord) }
    })
  }

  async startCase(
    runId: number,
    caseId: number,
    now: number,
  ): Promise<AcceptanceCaseRecord | null> {
    return this.db.transaction(async (tx) => {
      const run = await findAcceptanceRunForUpdate(tx, runId)
      if (run?.status !== 'running') return null
      const [row] = await tx
        .update(acceptanceCases)
        .set({ status: 'running', startedAt: now, updatedAt: now })
        .where(
          and(
            eq(acceptanceCases.id, caseId),
            eq(acceptanceCases.runId, runId),
            eq(acceptanceCases.status, 'queued'),
          ),
        )
        .returning()
      return row ? caseRecord(row) : null
    })
  }

  async bindCaseResources(
    runId: number,
    caseId: number,
    taskId: number,
    sessionId: number,
    now: number,
  ): Promise<AcceptanceCaseRecord | null> {
    return this.db.transaction(async (tx) => {
      const run = await findAcceptanceRunForUpdate(tx, runId)
      if (run?.status !== 'running') return null
      const [row] = await tx
        .update(acceptanceCases)
        .set({ taskId, sessionId, updatedAt: now })
        .where(
          and(
            eq(acceptanceCases.id, caseId),
            eq(acceptanceCases.runId, runId),
            inArray(acceptanceCases.status, ['queued', 'running']),
            or(isNull(acceptanceCases.taskId), eq(acceptanceCases.taskId, taskId)),
            or(isNull(acceptanceCases.sessionId), eq(acceptanceCases.sessionId, sessionId)),
          ),
        )
        .returning()
      return row ? caseRecord(row) : null
    })
  }

  async finishCase(raw: AcceptanceCaseFinish): Promise<AcceptanceCaseRecord | null> {
    const input = AcceptanceCaseFinishSchema.parse(raw)
    return this.db.transaction(async (tx) => {
      const run = await findAcceptanceRunForUpdate(tx, input.runId)
      if (run?.status !== 'running') return null
      await tx.execute(
        sql`SELECT "id" FROM "acceptanceCases" WHERE "id" = ${input.caseId} FOR UPDATE`,
      )
      const [row] = await tx
        .update(acceptanceCases)
        .set({
          status: input.status,
          evidence: input.evidence ?? null,
          error: input.error ?? null,
          taskId: input.taskId,
          sessionId: input.sessionId,
          completedAt: input.now,
          updatedAt: input.now,
        })
        .where(
          and(
            eq(acceptanceCases.id, input.caseId),
            eq(acceptanceCases.runId, input.runId),
            eq(acceptanceCases.status, 'running'),
          ),
        )
        .returning()
      return row ? caseRecord(row) : null
    })
  }

  async failUnfinishedCases(runId: number, error: AcceptanceError, now: number): Promise<number> {
    const parsed = AcceptanceErrorSchema.parse(error)
    return this.db.transaction(async (tx) => {
      const run = await findAcceptanceRunForUpdate(tx, runId)
      if (!run || !['cancelling', 'cleanup_pending'].includes(run.status)) return 0
      const rows = await tx
        .update(acceptanceCases)
        .set({ status: 'failed', error: parsed, completedAt: now, updatedAt: now })
        .where(
          and(
            eq(acceptanceCases.runId, runId),
            inArray(acceptanceCases.status, ['queued', 'running']),
          ),
        )
        .returning({ id: acceptanceCases.id })
      return rows.length
    })
  }
}
