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
import { assertComputerIdentity, requireComputerPrincipal } from './computer-principal.js'
import { deriveComputerReachability } from './computer-reachability.js'
import { DaemonRegistrationSchema, registerDaemon } from './computer-registration.js'
import {
  listDaemonBuildIds,
  resolveDaemonInstallPlan,
  resolveServerArtifactsDir,
} from './daemon-artifacts.js'
import { DaemonClientError } from './daemon-client.js'
import { buildDaemonInstallCommand } from './daemon-install-command.js'
import { encodeDaemonInstallConfig } from './daemon-install-config.js'
import { agents, computers, sessions, users } from './db/schema.js'
import { mapPostgresError } from './postgres-errors.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { readServerDeployment } from './server-deployment.js'

const ENROLLMENT_TTL_MS = 24 * 60 * 60 * 1000

function computerResponse(
  row: typeof computers.$inferSelect,
  ownerDisplayName: string | null = null,
  daemonLatestBuildId: string | null = null,
) {
  return {
    id: row.id,
    name: row.name,
    platform: canonicalComputerPlatform(row.platform),
    arch: row.arch,
    reachability: deriveComputerReachability(row.lastSeenAt),
    lastSeenAt: row.lastSeenAt,
    daemonInstalledBuildId: row.daemonInstalledBuildId,
    daemonSyncStatus: row.daemonSyncStatus,
    daemonLatestBuildId,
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
  const daemonLatestBuildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
  return {
    items: rows.map((row) =>
      computerResponse(row.computer, row.ownerDisplayName, daemonLatestBuildId),
    ),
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
  const daemonLatestBuildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
  return computerResponse(row.computer, row.ownerDisplayName, daemonLatestBuildId)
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
    const daemonLatestBuildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
    return computerResponse(updated, null, daemonLatestBuildId)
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
  const encoded = encodeDaemonInstallConfig({
    serverUrl: ctx.deps.internalUrl,
    computerId: p.id,
    enrollmentCode: result.enrollmentCode,
  })
  // 制品与部署代号都取自 Server 运行期事实：任一缺失时命令为 null，仍返回 200，
  // 由界面给出明确空态/配置提示，不抛错也不拼出会失败的命令。
  const buildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
  return {
    ...encoded,
    expiresAt,
    buildId,
    installCommand: buildDaemonInstallCommand({
      serverUrl: encoded.serverUrl,
      buildId,
      daemonInstallConfig: encoded.daemonInstallConfig,
      deployment: readServerDeployment(),
    }),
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

const hostSyncRequestSchema = z
  .object({
    installedBuildId: z.string().min(1).nullable(),
    status: z.enum(['ok', 'failed']),
    lastError: z.string().nullable().optional(),
  })
  .strict()

const DAEMON_ARTIFACT_MISSING_MESSAGE = 'Daemon artifact is missing for the target build'

type HostSyncResult =
  | { action: 'none' }
  | { action: 'install'; buildId: string; path: string; sha256: string }

const daemonHostSync: RpcHandler = async (ctx, raw) => {
  const principal = requireComputerPrincipal(ctx)
  const p = parse(hostSyncRequestSchema, raw)
  const root = resolveServerArtifactsDir()
  return db(ctx).transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(computers)
      .where(and(eq(computers.id, principal.computerId), isNull(computers.deletedAt)))
      .for('update')
      .limit(1)
    if (!row)
      throw new RpcError('ComputerNotFound', 'Computer not found', {
        computerId: principal.computerId,
      })
    const at = now()
    const installed = p.installedBuildId
    const patch: Partial<typeof computers.$inferInsert> = {
      daemonLastSyncAt: at,
      updatedAt: at,
    }
    if (installed !== null && installed !== row.daemonInstalledBuildId)
      patch.daemonInstalledBuildId = installed
    const target = row.daemonTargetBuildId
    let result: HostSyncResult
    if (p.status === 'failed') {
      patch.daemonTargetBuildId = null
      patch.daemonSyncStatus = 'failed'
      patch.daemonLastError = p.lastError ?? null
      result = { action: 'none' }
    } else if (target !== null && target !== installed) {
      const plan = resolveDaemonInstallPlan(
        root,
        target,
        canonicalComputerPlatform(row.platform),
        row.arch,
      )
      if (plan) {
        patch.daemonSyncStatus = 'installing'
        result = {
          action: 'install',
          buildId: plan.buildId,
          path: plan.path,
          sha256: plan.sha256,
        }
      } else {
        patch.daemonTargetBuildId = null
        patch.daemonSyncStatus = 'failed'
        patch.daemonLastError = DAEMON_ARTIFACT_MISSING_MESSAGE
        result = { action: 'none' }
      }
    } else if (target !== null && target === installed) {
      patch.daemonTargetBuildId = null
      patch.daemonSyncStatus = 'ok'
      patch.daemonLastError = null
      result = { action: 'none' }
    } else {
      result = { action: 'none' }
    }
    await tx.update(computers).set(patch).where(eq(computers.id, principal.computerId))
    return result
  })
}

const computerUpgradeDaemon: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, buildId: z.string().min(1).optional() }).strict(), raw)
  const root = resolveServerArtifactsDir()
  return db(ctx).transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.id))
      .for('update')
      .limit(1)
    if (!row || row.deletedAt !== null)
      throw new RpcError('ComputerNotFound', 'Computer not found', { computerId: p.id })
    if (row.daemonInstalledBuildId === null)
      throw new RpcError(
        'ComputerNeverInstalled',
        'Daemon has never been installed on this computer',
        { computerId: p.id },
      )
    const buildId = p.buildId ?? listDaemonBuildIds(root)[0] ?? null
    if (buildId === null)
      throw new RpcError('DaemonArtifactMissing', 'No Daemon artifact is available', {
        computerId: p.id,
      })
    if (buildId === row.daemonInstalledBuildId)
      throw new RpcError('AlreadyUpToDate', 'Daemon is already at the requested build', {
        computerId: p.id,
        buildId,
      })
    if (!resolveDaemonInstallPlan(root, buildId, canonicalComputerPlatform(row.platform), row.arch))
      throw new RpcError('DaemonArtifactMissing', 'Daemon artifact is missing for this computer', {
        computerId: p.id,
        buildId,
      })
    await tx
      .update(computers)
      .set({
        daemonTargetBuildId: buildId,
        daemonSyncStatus: 'installing',
        daemonLastError: null,
        updatedAt: now(),
      })
      .where(eq(computers.id, p.id))
    return { accepted: true, buildId }
  })
}

export function registerComputerRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/create': computerCreate,
    'computer/list': computerList,
    'computer/get': computerGet,
    'computer/rename': computerRename,
    'computer/installConfig': computerInstall,
    'computer/upgradeDaemon': computerUpgradeDaemon,
    'daemon/computer/enroll': computerEnroll,
    'daemon/computer/register': computerRegister,
    'daemon/hostSync': daemonHostSync,
    'computer/delete': computerDelete,
  }))
    register(method, handler)
}
