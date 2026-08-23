import { eq } from 'drizzle-orm'
import { type AcceptanceRunRecord, AcceptanceRunRecordSchema } from './acceptance-contract.js'
import type { ServerOrm } from './db/database.js'
import { acceptanceRuns } from './db/schema.js'

export type AcceptanceTransaction = Parameters<Parameters<ServerOrm['transaction']>[0]>[0]

export function acceptanceRunRecord(row: typeof acceptanceRuns.$inferSelect): AcceptanceRunRecord {
  return AcceptanceRunRecordSchema.parse(row)
}

export async function findAcceptanceRunForUpdate(tx: AcceptanceTransaction, runId: number) {
  const [row] = await tx
    .select()
    .from(acceptanceRuns)
    .where(eq(acceptanceRuns.id, runId))
    .for('update')
  return row
}
