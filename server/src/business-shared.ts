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
    object_type: type,
    object_id: String(id),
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
    agent_ids: stringArray(row.agent_ids),
    paused_agent_ids: stringArray(row.paused_agent_ids),
    related_ids: stringArray(row.related_ids),
    recurring_agent_ids: stringArray(row.recurring_agent_ids),
    credential_ids: stringArray(row.credential_ids),
    referenced_repo_ids: stringArray(row.referenced_repo_ids),
    is_recurring: Boolean(row.is_recurring),
    privileged_mode: Boolean(row.privileged_mode),
    auto_follow_up_enabled: Boolean(row.auto_follow_up_enabled),
  }
}
export function assertComputer(db: Database.Database, computerId: string) {
  const computer = getRow(db, 'computers', computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: computerId })
  if (computer.deleted_at !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computer_id: computerId })
  return computer
}
export type Register = (method: string, handler: RpcHandler) => void
