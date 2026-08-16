import type Database from 'better-sqlite3'
import { z } from 'zod'
import { RpcError, type RpcHandler } from './rpc.js'

export const IdSchema = z.number().int().positive().safe()
export const NameSchema = z.string().trim().min(1)

export function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw)
  if (!result.success)
    throw new RpcError('InvalidParams', result.error.issues[0]?.message ?? 'Invalid params')
  return result.data
}
export function sql(ctx: Parameters<RpcHandler>[0]): Database.Database {
  return ctx.deps.db.sqlite
}
export function getRow(
  db: Database.Database,
  table: string,
  id: string | number,
): Record<string, unknown> | undefined {
  return db.prepare(`SELECT * FROM ${table} WHERE id=?`).get(id) as
    | Record<string, unknown>
    | undefined
}
export function objectNotFound(type: string, id: string | number): never {
  throw new RpcError('ObjectNotFound', `${type} not found`, {
    objectType: type,
    objectId: String(id),
  })
}
export const stamp = () => Date.now()
export function stringArray(value: unknown): string[] {
  if (typeof value !== 'string') throw new Error('InvalidCanonicalJson')
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string'))
    throw new Error('InvalidCanonicalJson')
  return parsed
}
export function numberArray(value: unknown): number[] {
  if (typeof value !== 'string') throw new Error('InvalidCanonicalJson')
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || !parsed.every((item) => Number.isInteger(item) && item > 0))
    throw new Error('InvalidCanonicalJson')
  return parsed
}
export function repoRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    name: String(row.name),
    repoType: String(row.repoType),
    computerId: row.computerId === null ? null : Number(row.computerId),
    gitUrl: row.gitUrl === null ? null : String(row.gitUrl),
    branch: row.branch === null ? 'main' : String(row.branch),
    localPath: row.localPath === null ? null : String(row.localPath),
    description: row.description === null ? null : String(row.description),
    subdirectory: row.subdirectory === null ? null : String(row.subdirectory),
    allowInitScript: Number(row.allowInitScript) === 1,
    initSh: row.initSh === null ? null : String(row.initSh),
    workdirCacheJson: row.workdirCacheJson === null ? null : String(row.workdirCacheJson),
    credentialIds: numberArray(row.credentialIds),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}
export function taskRow(row: Record<string, unknown>) {
  return {
    id: Number(row.id),
    repoId: Number(row.repoId),
    title: String(row.title),
    description: String(row.description),
    status: String(row.status),
    agentIds: numberArray(row.agentIds),
    pausedAgentIds: numberArray(row.pausedAgentIds),
    executorAgentId: row.executorAgentId === null ? null : Number(row.executorAgentId),
    reviewerAgentId: row.reviewerAgentId === null ? null : Number(row.reviewerAgentId),
    lastEventId: row.lastEventId === null ? null : Number(row.lastEventId),
    relatedIds: numberArray(row.relatedIds),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
    closedAt: row.closedAt === null ? null : Number(row.closedAt),
    isRecurring: Number(row.isRecurring) === 1,
    recurrenceRule: row.recurrenceRule === null ? null : String(row.recurrenceRule),
    dtstart: row.dtstart === null ? null : Number(row.dtstart),
    lastTriggeredAt: row.lastTriggeredAt === null ? null : Number(row.lastTriggeredAt),
    recurringAgentIds: numberArray(row.recurringAgentIds),
    nextRunAt: row.nextRunAt === null ? null : Number(row.nextRunAt),
    workflowStage: String(row.workflowStage),
    privilegedMode: Number(row.privilegedMode) === 1,
    credentialIds: numberArray(row.credentialIds),
    referencedRepoIds: numberArray(row.referencedRepoIds),
    autoFollowUpEnabled: Number(row.autoFollowUpEnabled) === 1,
    autoFollowUpLastActivityAt:
      row.autoFollowUpLastActivityAt === null ? null : Number(row.autoFollowUpLastActivityAt),
  }
}
export function assertComputer(db: Database.Database, computerId: number) {
  const computer = getRow(db, 'computers', computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', {
      computerId: computerId,
    })
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', {
      computerId: computerId,
    })
  return computer
}
export type Register = (method: string, handler: RpcHandler) => void
