import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { softDeleteAgents } from './agent-deletion.js'
import {
  assertComputer,
  sql as db,
  IdSchema,
  NameSchema,
  stamp as now,
  parse,
  type Register,
} from './business-shared.js'
import { recordSessionChange } from './committed-changes.js'
import { deriveComputerReachability } from './computer-reachability.js'
import { DaemonRegistrationSchema, registerDaemon } from './computer-registration.js'
import { agents, computers, sessions } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'

function shellQuote(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`
}
function posixInstallCommand(internalUrl: string, computerId: number): string {
  return `./install.sh --server-url ${shellQuote(internalUrl)} --computer-id ${shellQuote(String(computerId))}`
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
    return { computerId: created.id }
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
      .where(and(eq(computers.id, p.id), isNull(computers.deletedAt)))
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
  return {
    computerId: p.id,
    serverUrl: ctx.deps.internalUrl,
    posixCommand: posixInstallCommand(ctx.deps.internalUrl, p.id),
  }
}

const computerRegister: RpcHandler = async (ctx, raw) => {
  const p = parse(DaemonRegistrationSchema, raw)
  await registerDaemon(ctx, p)
  return { ok: true, computerId: p.computerId }
}

const computerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const result = await ctx.deps.committedChanges.transaction(db(ctx), async (tx, changes) => {
    const [computer] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.id))
      .for('update')
      .limit(1)
    if (!computer)
      throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
    if (computer.deletedAt !== null) return { sessionIds: [], taskIds: [], endpoint: null }
    const at = now()
    const computerAgents = await tx
      .select({ id: agents.id })
      .from(agents)
      .where(and(eq(agents.computerId, p.id), isNull(agents.deletedAt)))
    const deletedAgents = await softDeleteAgents(
      tx,
      computerAgents.map((agent) => agent.id),
      at,
      changes,
      'computer_deleted',
    )
    const ended = await tx
      .update(sessions)
      .set({
        desiredState: 'ended',
        desiredReason: 'computer_deleted',
        desiredEndedAt: at,
        updatedAt: at,
      })
      .where(and(eq(sessions.computerId, p.id), eq(sessions.desiredState, 'active')))
      .returning()
    for (const session of ended) recordSessionChange(changes, 'updated', session)
    await tx
      .update(computers)
      .set({ name: `${computer.name} #${computer.id}`, deletedAt: at, updatedAt: at })
      .where(eq(computers.id, p.id))
    return {
      sessionIds: [
        ...new Set([...deletedAgents.sessionIds, ...ended.map((session) => session.id)]),
      ],
      taskIds: deletedAgents.taskIds,
      endpoint: computer.daemonEndpoint,
    }
  })
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  for (const sessionId of result.sessionIds)
    ctx.deps.coordinator.enqueueSession(sessionId, result.endpoint ?? undefined)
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
