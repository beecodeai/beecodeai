import { and, asc, eq, isNull } from 'drizzle-orm'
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
import { deriveComputerReachability } from './computer-reachability.js'
import { computers, sessions } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}
function installCommand(internalUrl: string, computerId: number): string {
  return `./install.sh install --server-url ${shellQuote(internalUrl)} --computer-id ${shellQuote(String(computerId))}`
}

function computerResponse(row: typeof computers.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    reachability: deriveComputerReachability(row.lastSeenAt),
    lastSeenAt: row.lastSeenAt,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

const computerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ name: NameSchema }), raw)
  const time = now()
  try {
    const [created] = await db(ctx)
      .insert(computers)
      .values({ name: p.name, createdAt: time, updatedAt: time })
      .returning({ id: computers.id })
    if (!created) throw new Error('Computer insert returned no row')
    return {
      computerId: created.id,
      installCommand: installCommand(ctx.deps.internalUrl, created.id),
    }
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const computerList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ includeDeleted: z.boolean().optional() }), raw)
  const rows = await db(ctx)
    .select()
    .from(computers)
    .where(p.includeDeleted ? undefined : isNull(computers.deletedAt))
    .orderBy(asc(computers.createdAt), asc(computers.id))
  return {
    items: rows.map(computerResponse),
  }
}

const computerGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const [row] = await db(ctx).select().from(computers).where(eq(computers.id, p.id))
  if (!row) throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
  return computerResponse(row)
}

const computerRename: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, name: NameSchema }), raw)
  try {
    const [updated] = await db(ctx)
      .update(computers)
      .set({ name: p.name, updatedAt: now() })
      .where(eq(computers.id, p.id))
      .returning()
    if (!updated) throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
    return computerResponse(updated)
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const computerInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  await assertComputer(db(ctx), p.id)
  return { computerId: p.id, installCommand: installCommand(ctx.deps.internalUrl, p.id) }
}

const computerRegister: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      instanceId: z.string().min(1).max(200),
      daemonUrl: z.string(),
    }),
    raw,
  )
  const computer = await getRow(db(ctx), 'computers', p.computerId)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.computerId })
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: p.computerId })
  const priorInstanceId = computer.instanceId === null ? null : String(computer.instanceId)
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
    const health = await ctx.deps.daemonClient.health(
      endpoint,
      p.computerId,
      p.instanceId,
      ctx.requestId,
    )
    if (health.computerId !== p.computerId || health.instanceId !== p.instanceId)
      throw new RpcError('EndpointUnreachable', 'Daemon endpoint identity does not match')
  } catch (error) {
    if (error instanceof RpcError) throw error
    throw new RpcError('EndpointUnreachable', 'Daemon endpoint is unreachable')
  }
  const at = now()
  const sameInstance = priorInstanceId === p.instanceId
  const [updated] = await db(ctx)
    .update(computers)
    .set({
      daemonEndpoint: endpoint,
      instanceId: p.instanceId,
      lastSeenAt: at,
      updatedAt: at,
      ...(sameInstance ? {} : { lastReportSeq: 0 }),
    })
    .where(
      and(
        eq(computers.id, p.computerId),
        isNull(computers.deletedAt),
        priorInstanceId === null
          ? isNull(computers.instanceId)
          : eq(computers.instanceId, priorInstanceId),
      ),
    )
    .returning({ id: computers.id })
  if (!updated)
    throw new RpcError(
      'DaemonInstanceSuperseded',
      'Computer registration changed while endpoint identity was checked',
    )
  ctx.deps.computerReachability.notePersistedEvidence(p.computerId, at)
  queueMicrotask(() => ctx.deps.coordinator.enqueueComputer(p.computerId))
  return { ok: true, computerId: p.computerId }
}

const computerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const ids: number[] = []
  let endpoint: string | null = null
  await db(ctx).transaction(async (tx) => {
    const [computer] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.id))
      .for('update')
      .limit(1)
    if (!computer)
      throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
    if (computer.deletedAt !== null) return
    endpoint = computer.daemonEndpoint
    const active = await tx
      .select({ id: sessions.id })
      .from(sessions)
      .where(and(eq(sessions.computerId, p.id), eq(sessions.desiredState, 'active')))
    ids.push(...active.map((row) => row.id))
    const at = now()
    if (ids.length > 0)
      await tx
        .update(sessions)
        .set({
          desiredState: 'ended',
          desiredReason: 'computer_deleted',
          desiredEndedAt: at,
          updatedAt: at,
        })
        .where(and(eq(sessions.computerId, p.id), eq(sessions.desiredState, 'active')))
    await tx.update(computers).set({ deletedAt: at, updatedAt: at }).where(eq(computers.id, p.id))
  })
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
