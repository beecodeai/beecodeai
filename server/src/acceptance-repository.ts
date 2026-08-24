import { and, desc, eq, inArray, isNull, lt, or } from 'drizzle-orm'
import { AcceptanceCaseRepository } from './acceptance-case-repository.js'
import {
  ACCEPTANCE_ACTIVE_STATUSES,
  ACCEPTANCE_RUN_TRANSITIONS,
  ACCEPTANCE_TERMINAL_STATUSES,
  type AcceptanceCleanup,
  type AcceptanceError,
  AcceptanceErrorSchema,
  type AcceptanceOwnedResources,
  AcceptanceOwnedResourcesSchema,
  type AcceptanceRunCreate,
  AcceptanceRunCreateSchema,
  type AcceptanceRunRecord,
  type AcceptanceRunStatus,
  type AcceptanceSummary,
  AcceptanceSummarySchema,
  EMPTY_ACCEPTANCE_CLEANUP,
  EMPTY_ACCEPTANCE_OWNED_RESOURCES,
  EMPTY_ACCEPTANCE_SUMMARY,
} from './acceptance-contract.js'
import { acceptancePostgresFact } from './acceptance-postgres-error.js'
import { acceptanceRunRecord, findAcceptanceRunForUpdate } from './acceptance-repository-shared.js'
import { acceptanceCases, acceptanceRuns } from './db/schema.js'
import { RpcError } from './errors.js'

const activeStatuses: AcceptanceRunStatus[] = [...ACCEPTANCE_ACTIVE_STATUSES]
const terminalStatuses: AcceptanceRunStatus[] = [...ACCEPTANCE_TERMINAL_STATUSES]

export class AcceptanceRepository extends AcceptanceCaseRepository {
  async createRun(raw: AcceptanceRunCreate): Promise<AcceptanceRunRecord> {
    const input = AcceptanceRunCreateSchema.parse(raw)
    try {
      const [row] = await this.db
        .insert(acceptanceRuns)
        .values({
          profile: input.profile,
          rounds: input.rounds,
          targets: input.targets,
          status: 'queued',
          environment: input.environment,
          ownedResources: structuredClone(EMPTY_ACCEPTANCE_OWNED_RESOURCES),
          summary: structuredClone(EMPTY_ACCEPTANCE_SUMMARY),
          cleanup: structuredClone(EMPTY_ACCEPTANCE_CLEANUP),
          createdAt: input.now,
          updatedAt: input.now,
        })
        .returning()
      if (!row) throw new Error('Acceptance run insert returned no row')
      return acceptanceRunRecord(row)
    } catch (error) {
      if (
        acceptancePostgresFact(error, 'code') !== '23505' ||
        acceptancePostgresFact(error, 'constraint') !== 'idx_acceptanceRuns_single_active'
      )
        throw error
      const active = await this.getActiveRun()
      if (!active) throw error
      throw new RpcError('RunAlreadyActive', 'An acceptance run is already active', {
        id: active.id,
        profile: active.profile,
        rounds: active.rounds,
        status: active.status,
        createdAt: active.createdAt,
      })
    }
  }

  async getRun(id: number): Promise<AcceptanceRunRecord | null> {
    const [row] = await this.db
      .select()
      .from(acceptanceRuns)
      .where(eq(acceptanceRuns.id, id))
      .limit(1)
    return row ? acceptanceRunRecord(row) : null
  }

  async getActiveRun(): Promise<AcceptanceRunRecord | null> {
    const [row] = await this.db
      .select()
      .from(acceptanceRuns)
      .where(inArray(acceptanceRuns.status, activeStatuses))
      .limit(1)
    return row ? acceptanceRunRecord(row) : null
  }

  async listRuns(
    limit = 20,
    before?: { createdAt: number; id: number },
  ): Promise<AcceptanceRunRecord[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new Error('Invalid run list limit')
    const cursor = before
      ? or(
          lt(acceptanceRuns.createdAt, before.createdAt),
          and(eq(acceptanceRuns.createdAt, before.createdAt), lt(acceptanceRuns.id, before.id)),
        )
      : undefined
    const rows = await this.db
      .select()
      .from(acceptanceRuns)
      .where(cursor)
      .orderBy(desc(acceptanceRuns.createdAt), desc(acceptanceRuns.id))
      .limit(limit)
    return rows.map(acceptanceRunRecord)
  }

  async transitionRun(
    runId: number,
    expected: AcceptanceRunStatus[],
    next: AcceptanceRunStatus,
    now: number,
    error?: AcceptanceError,
  ): Promise<AcceptanceRunRecord | null> {
    if (expected.some((status) => !ACCEPTANCE_RUN_TRANSITIONS[status].includes(next)))
      throw new Error(`Illegal acceptance run transition to ${next}`)
    if (next === 'failed' && !error) throw new Error('Failed acceptance run requires an error')
    const values = {
      status: next,
      updatedAt: now,
      ...(error ? { error: AcceptanceErrorSchema.parse(error) } : {}),
      ...(next === 'running' ? { startedAt: now } : {}),
      ...(next === 'cancelling' ? { cancelRequestedAt: now } : {}),
      ...(next === 'cleanup_pending' ? { cleanupStartedAt: now } : {}),
      ...(terminalStatuses.includes(next) ? { completedAt: now, error: error ?? null } : {}),
    }
    const [row] = await this.db
      .update(acceptanceRuns)
      .set(values)
      .where(and(eq(acceptanceRuns.id, runId), inArray(acceptanceRuns.status, expected)))
      .returning()
    return row ? acceptanceRunRecord(row) : null
  }

  async requestCancel(runId: number, now: number): Promise<AcceptanceRunRecord | null> {
    return this.db.transaction(async (tx) => {
      const current = await findAcceptanceRunForUpdate(tx, runId)
      if (!current) return null
      if (!['queued', 'running'].includes(current.status)) return acceptanceRunRecord(current)
      const [row] = await tx
        .update(acceptanceRuns)
        .set({ status: 'cancelling', cancelRequestedAt: now, updatedAt: now })
        .where(eq(acceptanceRuns.id, runId))
        .returning()
      return row ? acceptanceRunRecord(row) : null
    })
  }

  async freezeActiveRunForStartup(
    now: number,
    restarted: AcceptanceError,
    cancelled: AcceptanceError,
  ) {
    return this.db.transaction(async (tx) => {
      const [candidate] = await tx
        .select({ id: acceptanceRuns.id })
        .from(acceptanceRuns)
        .where(inArray(acceptanceRuns.status, ['queued', 'running', 'cancelling']))
        .limit(1)
      if (!candidate) return null
      const current = await findAcceptanceRunForUpdate(tx, candidate.id)
      if (!current || !['queued', 'running', 'cancelling'].includes(current.status)) return null
      const error = current.status === 'cancelling' ? cancelled : restarted
      const [row] = await tx
        .update(acceptanceRuns)
        .set({
          status: 'cleanup_pending',
          cleanupStartedAt: now,
          updatedAt: now,
          error: AcceptanceErrorSchema.parse(error),
        })
        .where(eq(acceptanceRuns.id, current.id))
        .returning()
      return row ? acceptanceRunRecord(row) : null
    })
  }

  async updateOwnedResources(
    runId: number,
    expected: AcceptanceRunStatus[],
    update: (current: AcceptanceOwnedResources) => AcceptanceOwnedResources,
    now: number,
  ) {
    return this.db.transaction(async (tx) => {
      const current = await findAcceptanceRunForUpdate(tx, runId)
      if (!current || !expected.includes(current.status as AcceptanceRunStatus)) return null
      const resources = AcceptanceOwnedResourcesSchema.parse(current.ownedResources)
      const next = AcceptanceOwnedResourcesSchema.parse(update(structuredClone(resources)))
      const [row] = await tx
        .update(acceptanceRuns)
        .set({ ownedResources: next, updatedAt: now })
        .where(eq(acceptanceRuns.id, runId))
        .returning()
      return row ? acceptanceRunRecord(row) : null
    })
  }

  async replaceSummary(runId: number, summary: AcceptanceSummary, now: number) {
    const parsed = AcceptanceSummarySchema.parse(summary)
    return this.lockedRunUpdate(runId, activeStatuses, { summary: parsed, updatedAt: now })
  }

  async recordCleanupFailure(runId: number, error: AcceptanceError, now: number) {
    const parsed = AcceptanceErrorSchema.parse(error)
    return this.db.transaction(async (tx) => {
      const current = await findAcceptanceRunForUpdate(tx, runId)
      if (current?.status !== 'cleanup_pending') return null
      const cleanup: AcceptanceCleanup = {
        failureCount: current.cleanup.failureCount + 1,
        lastFailure: { at: now, error: parsed },
        confirmedAt: current.cleanup.confirmedAt,
      }
      const [row] = await tx
        .update(acceptanceRuns)
        .set({ cleanup, updatedAt: now })
        .where(eq(acceptanceRuns.id, runId))
        .returning()
      return row ? acceptanceRunRecord(row) : null
    })
  }

  async recordCleanupConfirmed(runId: number, now: number) {
    return this.db.transaction(async (tx) => {
      const current = await findAcceptanceRunForUpdate(tx, runId)
      if (current?.status !== 'cleanup_pending') return null
      const cleanup: AcceptanceCleanup = { ...current.cleanup, confirmedAt: now }
      const [row] = await tx
        .update(acceptanceRuns)
        .set({ cleanup, updatedAt: now })
        .where(eq(acceptanceRuns.id, runId))
        .returning()
      return row ? acceptanceRunRecord(row) : null
    })
  }

  private async lockedRunUpdate(
    runId: number,
    expected: AcceptanceRunStatus[],
    values: Partial<typeof acceptanceRuns.$inferInsert>,
  ) {
    return this.db.transaction(async (tx) => {
      const current = await findAcceptanceRunForUpdate(tx, runId)
      if (!current || !expected.includes(current.status as AcceptanceRunStatus)) return null
      const [row] = await tx
        .update(acceptanceRuns)
        .set(values)
        .where(eq(acceptanceRuns.id, runId))
        .returning()
      return row ? acceptanceRunRecord(row) : null
    })
  }

  async pruneDetailedTerminalRuns(retain = 20, now = Date.now()): Promise<AcceptanceRunRecord[]> {
    if (!Number.isInteger(retain) || retain < 0) throw new Error('Invalid acceptance retention')
    return this.db.transaction(async (tx) => {
      const old = await tx
        .select()
        .from(acceptanceRuns)
        .where(
          and(
            inArray(acceptanceRuns.status, terminalStatuses),
            isNull(acceptanceRuns.detailPrunedAt),
          ),
        )
        .orderBy(desc(acceptanceRuns.createdAt), desc(acceptanceRuns.id))
        .offset(retain)
      if (old.length === 0) return []
      const ids = old.map((row) => row.id)
      await tx
        .select({ id: acceptanceRuns.id })
        .from(acceptanceRuns)
        .where(inArray(acceptanceRuns.id, ids))
        .for('update')
      await tx.delete(acceptanceCases).where(inArray(acceptanceCases.runId, ids))
      const rows = await tx
        .update(acceptanceRuns)
        .set({ detailPrunedAt: now, updatedAt: now })
        .where(inArray(acceptanceRuns.id, ids))
        .returning()
      return rows.map(acceptanceRunRecord)
    })
  }
}
