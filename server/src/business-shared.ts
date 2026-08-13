import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { RpcError, type RpcHandler } from './rpc.js'

export const strict = <T extends z.ZodRawShape>(shape: T) => z.object(shape).strict()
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
export const uuid = (prefix: string) => `${prefix}_${randomUUID().replaceAll('-', '')}`
export function stringArray(value: unknown): string[] {
  if (typeof value !== 'string') throw new Error('InvalidCanonicalJson')
  const parsed: unknown = JSON.parse(value)
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string'))
    throw new Error('InvalidCanonicalJson')
  return parsed
}
export function taskRow(row: Record<string, unknown>) {
  return {
    ...row,
    agentIds: stringArray(row.agentIds),
    pausedAgentIds: stringArray(row.pausedAgentIds),
    relatedIds: stringArray(row.relatedIds),
    recurringAgentIds: stringArray(row.recurringAgentIds),
    credentialIds: stringArray(row.credentialIds),
    referencedRepoIds: stringArray(row.referencedRepoIds),
    isRecurring: Boolean(row.isRecurring),
    privilegedMode: Boolean(row.privilegedMode),
    autoFollowUpEnabled: Boolean(row.autoFollowUpEnabled),
  }
}
export function assertComputer(db: Database.Database, computerId: string) {
  const computer = getRow(db, 'computers', computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: computerId })
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: computerId })
  return computer
}
export type Register = (method: string, handler: RpcHandler) => void
