import { randomBytes, randomUUID } from 'node:crypto'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { softDeleteAgents } from './agent-deletion.js'
import {
  sql as db,
  IdSchema,
  NameSchema,
  stamp as now,
  parse,
  type Register,
} from './business-shared.js'
import { recordSessionChange } from './committed-changes.js'
import { canonicalComputerPlatform } from './computer-platform.js'
import { assertComputerIdentity } from './computer-principal.js'
import { deriveComputerReachability } from './computer-reachability.js'
import { DaemonRegistrationSchema, registerDaemon } from './computer-registration.js'
import { DaemonClientError } from './daemon-client.js'
import { encodeDaemonInstallConfig } from './daemon-install-config.js'
import { agents, computers, sessions, users } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'

const ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000

function computerResponse(
  row: typeof computers.$inferSelect,
  ownerDisplayName: string | null = null,
) {
  return {
    id: row.id,
    name: row.name,
    platform: canonicalComputerPlatform(row.platform),
    arch: row.arch,
    reachability: deriveComputerReachability(row.lastSeenAt),
    lastSeenAt: row.lastSeenAt,
    deletedAt: row.deletedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ownerUserId: row.ownerUserId,
    ownerDisplayName,
  }
}

const computerCreate: RpcHandler = async (ctx, raw) => {
  if (!ctx.humanPrincipal)
    throw new RpcError('AuthenticationRequired', 'Human authentication is required', undefined, 401)
  const p = parse(z.object({ name: NameSchema }), raw)
  const time = now()
  try {
    const [created] = await db(ctx)
      .insert(computers)
      .values({
        name: p.name,
        ownerUserId: ctx.humanPrincipal.userId,
        createdAt: time,
        updatedAt: time,
      })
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
    .select({ computer: computers, ownerDisplayName: users.displayName })
    .from(computers)
    .leftJoin(users, eq(users.id, computers.ownerUserId))
    .where(p.includeDeleted ? undefined : isNull(computers.deletedAt))
    .orderBy(asc(computers.createdAt), asc(computers.id))
  return {
    items: rows.map((row) => computerResponse(row.computer, row.ownerDisplayName)),
  }
}

const computerGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const [row] = await db(ctx)
    .select({ computer: computers, ownerDisplayName: users.displayName })
    .from(computers)
    .leftJoin(users, eq(users.id, computers.ownerUserId))
    .where(eq(computers.id, p.id))
  if (!row) throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
  return computerResponse(row.computer, row.ownerDisplayName)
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
  const time = now()
  const expiresAt = time + ENROLLMENT_TTL_MS
  const result = await db(ctx).transaction(async (tx) => {
    const [computer] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.id))
      .for('update')
      .limit(1)
    if (!computer || computer.deletedAt !== null)
      throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
    const enrollmentCode =
      computer.enrollmentCode !== null &&
      computer.enrollmentExpiresAt !== null &&
      computer.enrollmentExpiresAt > time
        ? computer.enrollmentCode
        : randomBytes(9).toString('base64url')
    await tx
      .update(computers)
      .set({ enrollmentCode, enrollmentExpiresAt: expiresAt, updatedAt: time })
      .where(eq(computers.id, p.id))
    return { enrollmentCode }
  })
  return {
    ...encodeDaemonInstallConfig({
      serverUrl: ctx.deps.internalUrl,
      computerId: p.id,
      enrollmentCode: result.enrollmentCode,
    }),
    expiresAt,
  }
}

const computerEnroll: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const enrollmentCode = ctx.rawEnrollmentCode
  if (!enrollmentCode)
    throw new RpcError('CredentialMissing', 'Enrollment credential is required', undefined, 401)
  return db(ctx).transaction(async (tx) => {
    const [computer] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.computerId))
      .for('update')
      .limit(1)
    if (!computer)
      throw new RpcError('ComputerNotFound', 'Computer not found', {
        computerId: p.computerId,
      })
    if (computer.deletedAt !== null)
      throw new RpcError('ComputerDeleted', 'Computer has been deleted', {
        computerId: p.computerId,
      })
    if (computer.enrollmentCode !== enrollmentCode)
      throw new RpcError('EnrollmentCodeInvalid', 'Enrollment code is invalid', undefined, 401)
    if (computer.enrollmentExpiresAt === null || computer.enrollmentExpiresAt <= now())
      throw new RpcError('EnrollmentCodeExpired', 'Enrollment code has expired')
    const computerToken =
      computer.computerToken ?? `${p.computerId}.${randomBytes(32).toString('base64url')}`
    if (computer.computerToken === null)
      await tx
        .update(computers)
        .set({ computerToken, updatedAt: now() })
        .where(eq(computers.id, p.computerId))
    return {
      computerId: p.computerId,
      serverUrl: ctx.deps.internalUrl,
      computerToken,
    }
  })
}

const computerRegister: RpcHandler = async (ctx, raw) => {
  const p = parse(DaemonRegistrationSchema, raw)
  assertComputerIdentity(ctx, p.computerId)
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
    if (computer.deletedAt !== null)
      return { sessionIds: [], taskIds: [], endpoint: null, computerToken: null }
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
    const endedSessions = await tx
      .update(sessions)
      .set({
        desiredState: 'ended',
        desiredReason: 'computer_deleted',
        desiredEndedAt: at,
        updatedAt: at,
      })
      .where(and(eq(sessions.computerId, p.id), eq(sessions.desiredState, 'active')))
      .returning()
    for (const session of endedSessions) recordSessionChange(changes, 'updated', session)
    await tx
      .update(computers)
      .set({
        name: `${computer.name} #${computer.id}`,
        enrollmentCode: null,
        enrollmentExpiresAt: null,
        computerToken: null,
        deletedAt: at,
        updatedAt: at,
      })
      .where(eq(computers.id, p.id))
    return {
      sessionIds: [
        ...new Set([...deletedAgents.sessionIds, ...endedSessions.map((session) => session.id)]),
      ],
      taskIds: deletedAgents.taskIds,
      endpoint: computer.daemonEndpoint,
      computerToken: computer.computerToken,
    }
  })
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  if (result.endpoint && result.computerToken && result.sessionIds.length > 0)
    void Promise.allSettled(
      result.sessionIds.map((sessionId) =>
        ctx.deps.daemonClient.stop(
          result.endpoint!,
          result.computerToken!,
          { sessionId, reason: 'computer_deleted' },
          randomUUID(),
        ),
      ),
    ).then((stops) => {
      for (const [index, stop] of stops.entries()) {
        if (stop.status === 'fulfilled') continue
        const category =
          stop.reason instanceof DaemonClientError ? stop.reason.code : 'InternalError'
        console.warn(
          `[computer-delete] computerId=${p.id} sessionId=${result.sessionIds[index]} remote stop unconfirmed category=${category}`,
        )
      }
    })
  return { deleted: true }
}

export function registerComputerRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/create': computerCreate,
    'computer/list': computerList,
    'computer/get': computerGet,
    'computer/rename': computerRename,
    'computer/installConfig': computerInstall,
    'daemon/computer/enroll': computerEnroll,
    'daemon/computer/register': computerRegister,
    'computer/delete': computerDelete,
  }))
    register(method, handler)
}
