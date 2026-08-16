import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  IdSchema,
  NameSchema,
  stamp as now,
  parse,
  type Register,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { mapSqliteError } from './sqlite-errors.js'

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
function installCommand(internalUrl: string, computerId: number): string {
  return `sudo bash daemon/install.sh --server-url ${shellQuote(internalUrl)} --computer-id ${shellQuote(String(computerId))}`
}
const computerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ name: NameSchema }), raw)
  const time = now()
  let computerId: number
  try {
    computerId = Number(
      db(ctx)
        .prepare(
          'INSERT INTO computers(name,daemonEndpoint,deletedAt,createdAt,updatedAt) VALUES(?,NULL,NULL,?,?)',
        )
        .run(p.name, time, time).lastInsertRowid,
    )
  } catch (error) {
    throw mapSqliteError(error)
  }
  return {
    computerId,
    installCommand: installCommand(ctx.deps.internalUrl, computerId),
  }
}
const computerList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ includeDeleted: z.boolean().optional() }), raw)
  return {
    items: db(ctx)
      .prepare(
        `SELECT * FROM computers ${p.includeDeleted ? '' : 'WHERE deletedAt IS NULL'} ORDER BY createdAt,id`,
      )
      .all(),
  }
}
const computerGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const row = getRow(db(ctx), 'computers', p.id)
  if (!row) throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
  return row
}
const computerRename: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, name: NameSchema }), raw)
  try {
    const result = db(ctx)
      .prepare('UPDATE computers SET name=?,updatedAt=? WHERE id=?')
      .run(p.name, now(), p.id)
    if (!result.changes)
      throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw mapSqliteError(error)
  }
  return getRow(db(ctx), 'computers', p.id)
}
const computerInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  assertComputer(db(ctx), p.id)
  return { computerId: p.id, installCommand: installCommand(ctx.deps.internalUrl, p.id) }
}

const computerRegister: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      daemonUrl: z.string(),
    }),
    raw,
  )
  const computer = getRow(db(ctx), 'computers', p.computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.computerId })
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: p.computerId })
  let endpoint: string
  try {
    const url = new URL(p.daemonUrl)
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      !url.hostname
    )
      throw new Error('invalid origin')
    endpoint = url.origin
  } catch {
    throw new RpcError('InvalidDaemonUrl', 'Daemon URL must be an HTTP(S) origin')
  }
  try {
    const health = await ctx.deps.daemonClient.health(endpoint, p.computerId, ctx.requestId)
    if (health.computerId !== p.computerId)
      throw new RpcError('EndpointUnreachable', 'Daemon endpoint identity does not match')
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('EndpointUnreachable', 'Daemon endpoint is unreachable')
  }
  db(ctx)
    .prepare('UPDATE computers SET daemonEndpoint=?,updatedAt=? WHERE id=? AND deletedAt IS NULL')
    .run(endpoint, now(), p.computerId)
  queueMicrotask(() => ctx.deps.coordinator.enqueueComputer(p.computerId))
  return { ok: true, computerId: p.computerId }
}

const computerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const sqlite = db(ctx)
  let endpoint: string | null = null
  const ids: number[] = []
  sqlite.transaction(() => {
    const computer = getRow(sqlite, 'computers', p.id)
    if (!computer)
      throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
    if (computer.deletedAt !== null) return
    endpoint = computer.daemonEndpoint as string | null
    const at = now()
    for (const row of sqlite
      .prepare("SELECT id FROM sessions WHERE computerId=? AND desiredState='active'")
      .all(p.id) as { id: number }[]) {
      sqlite
        .prepare(
          "UPDATE sessions SET desiredState='ended',desiredReason='computer_deleted',desiredEndedAt=?,updatedAt=? WHERE id=?",
        )
        .run(at, at, row.id)
      ids.push(row.id)
    }
    sqlite.prepare('UPDATE computers SET deletedAt=?,updatedAt=? WHERE id=?').run(at, at, p.id)
  })()
  for (const sessionId of ids) ctx.deps.coordinator.enqueueSession(sessionId, endpoint ?? undefined)
  return { deleted: true }
}

export function registerComputerRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/create': computerCreate,
    'computer/list': computerList,
    'computer/get': computerGet,
    'computer/rename': computerRename,
    'computer/installCommand': computerInstall,
    'daemon/computer/register': computerRegister,
    'computer/delete': computerDelete,
  }))
    register(method, handler)
}
