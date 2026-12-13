import { randomBytes } from 'node:crypto'
import { and, asc, count, eq, gte, inArray, isNotNull, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { softDeleteAgents } from './agent-deletion.js'
import { resolveArtifactsCacheDir } from './artifact-cache.js'
import { recordAudit, requireAuditActor } from './audit.js'
import {
  assertComputer,
  sql as db,
  IdSchema,
  NameSchema,
  stamp as now,
  parse,
  type Register,
  sql,
} from './business-shared.js'
import { resolveArtifactsBaseUrl } from './cloud-manifest.js'
import { recordSessionChange } from './committed-changes.js'
import { issueComputerEnrollmentCode } from './computer-enrollment.js'
import { canonicalComputerPlatform } from './computer-platform.js'
import { requireComputerPrincipal } from './computer-principal.js'
import { deriveComputerReachability } from './computer-reachability.js'
import { computerTokenHash } from './computer-token.js'
import {
  type DaemonInstallPlan,
  listDaemonBuildIds,
  resolveDaemonInstallPlan,
  resolveServerArtifactsDir,
} from './daemon-artifacts.js'
import { DaemonClientError } from './daemon-client.js'
import { buildDaemonInstallCommand } from './daemon-install-command.js'
import { decodeDaemonInstallConfig, encodeDaemonInstallConfig } from './daemon-install-config.js'
import {
  type DaemonUpgradeDecision,
  decideDaemonUpgrade,
  hasDaemonArtifactFile,
  INFLIGHT_STALE_MS,
  precheckDaemonUpgrade,
} from './daemon-upgrade.js'
import { agents, computers, sessions, users } from './db/schema.js'
import { enqueueGiteaSync } from './gitea-sync-outbox.js'
import { resolveInstallAddresses } from './install-addresses.js'
import { mapPostgresError } from './postgres-errors.js'
import { assertComputerControl, requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { SECRET_AAD } from './secret-fields.js'
import { readServerDeployment } from './server-deployment.js'

function computerResponse(
  row: typeof computers.$inferSelect,
  tunnelReachable: boolean,
  ownerDisplayName: string | null = null,
  daemonLatestBuildId: string | null = null,
) {
  return {
    id: row.id,
    name: row.name,
    platform: canonicalComputerPlatform(row.platform),
    arch: row.arch,
    reachability: deriveComputerReachability(row.lastSeenAt, tunnelReachable),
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
    throw new RpcError('AuthenticationRequired', '需要用户账号登录', undefined, 401)
  const p = parse(z.object({ name: NameSchema }), raw)
  const userId = ctx.humanPrincipal.userId
  const actor = await requireAuditActor(ctx)
  const time = now()
  try {
    const created = await db(ctx).transaction(async (tx) => {
      const [row] = await tx
        .insert(computers)
        .values({ name: p.name, ownerUserId: userId, createdAt: time, updatedAt: time })
        .returning({ id: computers.id })
      if (!row) throw new Error('Computer insert returned no row')
      await recordAudit(tx, {
        action: 'computer/create',
        targetType: 'computer',
        targetId: row.id,
        targetName: p.name,
        actor,
        after: { name: p.name, ownerUserId: userId },
        sourceIp: ctx.sourceIp ?? null,
        requestId: ctx.requestId,
      })
      return row
    })
    return { computerId: created.id }
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const computerList: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  // 软删=删除：列表始终排除已删电脑，不提供 includeDeleted 旁路。
  const rows = await db(ctx)
    .select({ computer: computers, ownerDisplayName: users.displayName })
    .from(computers)
    .leftJoin(users, eq(users.id, computers.ownerUserId))
    .where(isNull(computers.deletedAt))
    .orderBy(asc(computers.createdAt), asc(computers.id))
  const daemonLatestBuildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
  return {
    items: rows.map((row) =>
      computerResponse(
        row.computer,
        ctx.deps.daemonTransport.isReachable(row.computer.id),
        row.ownerDisplayName,
        daemonLatestBuildId,
      ),
    ),
  }
}

const computerGet: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const [row] = await db(ctx)
    .select({ computer: computers, ownerDisplayName: users.displayName })
    .from(computers)
    .leftJoin(users, eq(users.id, computers.ownerUserId))
    .where(and(eq(computers.id, p.id), isNull(computers.deletedAt)))
  if (!row) throw new RpcError('ComputerNotFound', '电脑不存在', { computerId: p.id })
  const daemonLatestBuildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
  return computerResponse(
    row.computer,
    ctx.deps.daemonTransport.isReachable(row.computer.id),
    row.ownerDisplayName,
    daemonLatestBuildId,
  )
}

const computerRename: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, name: NameSchema }), raw)
  const actor = await requireResourceActor(ctx)
  await assertComputerControl(db(ctx), actor, p.id)
  try {
    const [updated] = await db(ctx)
      .update(computers)
      .set({ name: p.name, updatedAt: now() })
      .where(and(eq(computers.id, p.id), isNull(computers.deletedAt)))
      .returning()
    if (!updated) throw new RpcError('ComputerNotFound', '电脑不存在', { computerId: p.id })
    const daemonLatestBuildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
    return computerResponse(
      updated,
      ctx.deps.daemonTransport.isReachable(updated.id),
      null,
      daemonLatestBuildId,
    )
  } catch (error) {
    throw mapPostgresError(error)
  }
}

const computerInstall: RpcHandler = async (ctx, raw) => {
  const human = ctx.humanPrincipal
  if (!human) throw new RpcError('AuthenticationRequired', '需要用户账号登录', undefined, 401)
  const p = parse(z.object({ id: IdSchema }), raw)
  const time = now()
  const box = ctx.deps.secretBox
  const actor = await requireAuditActor(ctx)
  const result = await db(ctx).transaction(async (tx) => {
    const [computer] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.id))
      .for('update')
      .limit(1)
    if (!computer) throw new RpcError('ComputerNotFound', '电脑不存在', { computerId: p.id })
    // 提权口修复：注册码只签发给 owner 或超管；归属判定先于删除态，非 owner 对已软删
    // Computer 也回 403，不泄漏删除态（提案 v8 §4）。
    if (Number(computer.ownerUserId) !== human.userId && !human.isSuperAdmin)
      throw new RpcError('PermissionDenied', '你没有管理该电脑的权限')
    if (computer.deletedAt !== null)
      throw new RpcError('ComputerNotFound', '电脑不存在', { computerId: p.id })
    const issued = await issueComputerEnrollmentCode(tx, computer, time, box)
    await recordAudit(tx, {
      action: 'computer/installConfig',
      targetType: 'computer',
      targetId: p.id,
      targetName: computer.name,
      actor,
      after: { issued: true },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return issued
  })
  // 制品与部署代号都取自 Server 运行期事实：任一缺失时命令为 null，仍返回 200，
  // 由界面给出明确空态/配置提示，不抛错也不拼出会失败的命令。
  const buildId = listDaemonBuildIds(resolveServerArtifactsDir())[0] ?? null
  // 每个可用地址一份安装方式；第一项是默认项（resolveInstallOrigin 的结果）。
  const installOptions = resolveInstallAddresses({
    requestOrigin: ctx.requestOrigin,
    internalUrl: ctx.deps.internalUrl,
    publicUrl: ctx.deps.publicUrl,
    configuredUrls: ctx.deps.publicUrls,
  }).map((serverUrl) => {
    const encoded = encodeDaemonInstallConfig({
      serverUrl,
      computerId: p.id,
      enrollmentCode: result.enrollmentCode,
    })
    return {
      serverUrl: encoded.serverUrl,
      daemonInstallConfig: encoded.daemonInstallConfig,
      installCommand: buildDaemonInstallCommand({
        serverUrl: encoded.serverUrl,
        buildId,
        daemonInstallConfig: encoded.daemonInstallConfig,
        deployment: readServerDeployment(),
      }),
    }
  })
  return {
    computerId: p.id,
    expiresAt: result.expiresAt,
    buildId,
    installOptions,
  }
}

const computerEnroll: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const enrollmentCode = ctx.rawEnrollmentCode
  if (!enrollmentCode) throw new RpcError('CredentialMissing', '缺少注册凭证', undefined, 401)
  const box = ctx.deps.secretBox
  const result = await db(ctx).transaction(async (tx) => {
    // 不加行锁：并发两次注册的结局本来就是「后到者覆盖令牌」，加锁只是把两次串行，
    // 结果完全相同。注册码校验与写入仍是同一个事务。
    const [computer] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.computerId))
      .limit(1)
    if (!computer)
      throw new RpcError('ComputerNotFound', '电脑不存在', {
        computerId: p.computerId,
      })
    if (computer.deletedAt !== null)
      throw new RpcError('ComputerDeleted', '电脑已删除', {
        computerId: p.computerId,
      })
    if (
      computer.enrollmentCode === null ||
      box.open(SECRET_AAD.computersEnrollmentCode, computer.enrollmentCode) !== enrollmentCode
    )
      throw new RpcError('EnrollmentCodeInvalid', '注册码无效', undefined, 401)
    if (computer.enrollmentExpiresAt === null || computer.enrollmentExpiresAt <= now())
      throw new RpcError('EnrollmentCodeExpired', '注册码已过期')
    const [ownerState] = await tx
      .select({ isReadOnly: users.isReadOnly })
      .from(users)
      .where(eq(users.id, computer.ownerUserId))
      .limit(1)
    if (ownerState?.isReadOnly)
      throw new RpcError('ReadOnlyAccount', '只读账号名下的电脑不能注册', undefined, 403)
    // 每次 Enroll 都签发新令牌：Enroll 成功即旧令牌失效。旧列不再读写。
    const computerToken = `${p.computerId}.${randomBytes(32).toString('base64url')}`
    await tx
      .update(computers)
      .set({ tokenHash: computerTokenHash(computerToken), updatedAt: now() })
      .where(eq(computers.id, p.computerId))
    const ownerUserId = Number(computer.ownerUserId)
    const [owner] = await tx
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, ownerUserId))
      .limit(1)
    await recordAudit(tx, {
      action: 'daemon/computer/enroll',
      targetType: 'computer',
      targetId: p.computerId,
      targetName: computer.name,
      actor: { type: 'user', userId: ownerUserId, name: owner?.displayName ?? null },
      after: {},
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return { computerToken }
  })
  // 新摘要已提交：断开旧隧道，旧 token 的连接不能继续以旧身份服务。
  ctx.deps.daemonTunnel.disconnect(p.computerId)
  return result
}

const prepareInstallConfig: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ code: z.string().min(1), serverUrl: z.string().min(1) }), raw)
  let requested: URL
  try {
    requested = new URL(p.serverUrl)
  } catch {
    throw new RpcError('InvalidServerUrl', 'serverUrl 不是合法地址', undefined, 400)
  }
  if (requested.protocol !== 'http:' && requested.protocol !== 'https:')
    throw new RpcError('InvalidServerUrl', 'serverUrl 必须是 http(s)', undefined, 400)
  if (!ctx.requestOrigin) throw new RpcError('InvalidServerUrl', '缺少请求来源地址', undefined, 400)
  let requestOrigin: URL
  try {
    requestOrigin = new URL(ctx.requestOrigin)
  } catch {
    throw new RpcError('InvalidServerUrl', '请求来源地址无效', undefined, 400)
  }
  // host 必须和本次请求一致；只放开 scheme（direct 模式固定 http，https 部署由客户端传）。
  if (requested.host !== requestOrigin.host)
    throw new RpcError(
      'InvalidServerUrl',
      '地址必须是当前服务器',
      { serverUrl: requested.origin, requestOrigin: requestOrigin.origin },
      400,
    )

  const decoded = decodeDaemonInstallConfig(p.code)
  if (!decoded) throw new RpcError('InstallConfigInvalid', '配置码格式不对')

  const box = ctx.deps.secretBox
  const [computer] = await db(ctx)
    .select()
    .from(computers)
    .where(eq(computers.id, decoded.computerId))
    .limit(1)
  if (!computer)
    throw new RpcError('ComputerNotFound', '这个配置码不属于这台服务器', {
      computerId: decoded.computerId,
    })
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', '这台电脑已被删除', {
      computerId: decoded.computerId,
    })
  if (
    computer.enrollmentCode === null ||
    box.open(SECRET_AAD.computersEnrollmentCode, computer.enrollmentCode) !== decoded.enrollmentCode
  )
    throw new RpcError('EnrollmentCodeInvalid', '配置码不对', undefined, 401)
  if (computer.enrollmentExpiresAt === null || computer.enrollmentExpiresAt <= now())
    throw new RpcError('EnrollmentCodeExpired', '配置码已过期')

  const [owner] = await db(ctx)
    .select({ isReadOnly: users.isReadOnly })
    .from(users)
    .where(eq(users.id, computer.ownerUserId))
    .limit(1)
  if (owner?.isReadOnly)
    throw new RpcError('ReadOnlyAccount', '只读账号不能接入电脑', undefined, 403)

  const encoded = encodeDaemonInstallConfig({
    // 保留调用方地址（包括 127.0.0.1）；不走 resolveInstallOrigin 的本机地址替换。
    serverUrl: requested.origin,
    computerId: computer.id,
    enrollmentCode: decoded.enrollmentCode,
  })
  return {
    code: encoded.daemonInstallConfig,
    serverUrl: encoded.serverUrl,
    computerId: computer.id,
    name: computer.name,
    expiresAt: Number(computer.enrollmentExpiresAt),
  }
}

/**
 * 接入器自读：当前电脑的名称、编号，以及服务端是否看到它。
 *
 * 手机接入已有服务器后，界面要显示最新名称（服务器上改名后刷新即更新），
 * 也要知道接入器隧道在不在线（进程活着不等于连上了服务器）。只读，不写库、不审计。
 */
const computerInfo: RpcHandler = async (ctx) => {
  const principal = requireComputerPrincipal(ctx)
  const [computer] = await db(ctx)
    .select({ id: computers.id, name: computers.name })
    .from(computers)
    .where(eq(computers.id, principal.computerId))
    .limit(1)
  if (!computer)
    throw new RpcError('ComputerNotFound', '电脑不存在', { computerId: principal.computerId })
  return {
    computerId: computer.id,
    name: computer.name,
    online: ctx.deps.daemonTransport.isReachable(computer.id),
  }
}

const computerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  const result = await ctx.deps.committedChanges.transaction(db(ctx), async (tx, changes) => {
    const [computer] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.id))
      .for('update')
      .limit(1)
    if (!computer) throw new RpcError('ComputerNotFound', '电脑不存在', { computerId: p.id })
    // 软删=删除：已软删 -> 404；非 owner/超管 -> 403（提案 v7 §3）
    await assertComputerControl(tx, actor, p.id)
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
        tokenHash: null,
        deletedAt: at,
        updatedAt: at,
      })
      .where(eq(computers.id, p.id))
    await enqueueGiteaSync(tx, 'computer', p.id)
    await recordAudit(tx, {
      action: 'computer/delete',
      targetType: 'computer',
      targetId: p.id,
      targetName: computer.name,
      actor: auditActor,
      before: { name: computer.name, ownerUserId: Number(computer.ownerUserId) },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return {
      sessionIds: [
        ...new Set([...deletedAgents.sessionIds, ...endedSessions.map((session) => session.id)]),
      ],
      taskIds: deletedAgents.taskIds,
    }
  })
  // 删除通知必须发出：owner 的其他端据此把电脑从列表移除。离线电脑不会走隧道断开那条路径，
  // 所以不能只依赖可达性变化时的 computer.updated。
  ctx.deps.globalEvents.publish({ type: 'computer.updated', computerId: p.id })
  // 中心撤权已完成；断开隧道即让 Daemon 在下次重连时经 authenticate 的 deletedAt 分支收到 4403
  // 并 drain 本机 Runtime。不再经隧道发 best-effort stop：disconnect 已移除 entry，stop 必然 ComputerOffline，
  // 既到不了 Daemon 又会产生误导告警。依赖 4403 是隧道化的终止路径。
  ctx.deps.daemonTunnel.disconnect(p.id)
  for (const taskId of result.taskIds) ctx.deps.coordinator.enqueueTask(taskId)
  return { deleted: true }
}

const desktopSyncRequestSchema = z.object({
  installedBuildId: z.string().min(1).nullable(),
  status: z.enum(['ok', 'failed']),
  lastError: z.string().nullable().optional(),
})

const DAEMON_ARTIFACT_MISSING_MESSAGE = 'Daemon artifact is missing for the target build'

type DesktopSyncResult =
  | { action: 'none' }
  | { action: 'install'; buildId: string; path: string; sha256: string }

const daemonDesktopSync: RpcHandler = async (ctx, raw) => {
  const principal = requireComputerPrincipal(ctx)
  const p = parse(desktopSyncRequestSchema, raw)
  const root = resolveServerArtifactsDir()
  return db(ctx).transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(computers)
      .where(and(eq(computers.id, principal.computerId), isNull(computers.deletedAt)))
      .for('update')
      .limit(1)
    if (!row)
      throw new RpcError('ComputerNotFound', '电脑不存在', {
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
    let result: DesktopSyncResult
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
      // 没有待装目标：走自动升级的短路判断。先做纯算术的便宜判断，命中就不查会话/不 COUNT/不碰文件。
      const catalog = ctx.deps.daemonUpgradeCatalog
      const pre =
        catalog === null
          ? ({ action: 'none', reason: 'no-target' } as const)
          : precheckDaemonUpgrade({
              latestBuildId: catalog.buildId,
              installedBuildId: installed,
              attemptedAt:
                row.daemonUpgradeAttemptedAt === null ? null : Number(row.daemonUpgradeAttemptedAt),
              now: at,
              startedAt: ctx.deps.startedAt,
            })
      let auto: DaemonUpgradeDecision | null = null
      let plan: DaemonInstallPlan | null = null
      if (pre.action === 'continue' && catalog !== null) {
        // 第 1 轮的忙闲判断最便宜、也最容易命中，先查；命中就不解析制品、不 COUNT、不读云端基址。
        if (pre.round === 0 && (await hasRunningSession(tx, principal.computerId))) {
          auto = { action: 'none', reason: 'busy-first-round' }
        } else {
          plan = catalog.plan(canonicalComputerPlatform(row.platform), row.arch)
          const file = plan === null ? '' : (plan.path.split('/').pop() ?? '')
          const artifactServable =
            plan !== null &&
            (hasDaemonArtifactFile({
              artifactsRoot: catalog.artifactsRoot,
              cacheRoot: resolveArtifactsCacheDir(),
              buildId: plan.buildId,
              file,
            }) ||
              (await resolveArtifactsBaseUrl(tx)) !== null)
          auto = decideDaemonUpgrade({
            latestBuildId: catalog.buildId,
            installedBuildId: installed,
            busy: false,
            inflight: await countInflightUpgrades(tx, at),
            artifactServable,
            attemptedAt:
              row.daemonUpgradeAttemptedAt === null ? null : Number(row.daemonUpgradeAttemptedAt),
            now: at,
            startedAt: ctx.deps.startedAt,
          })
        }
      }
      if (auto !== null && auto.action === 'install' && plan !== null) {
        patch.daemonTargetBuildId = auto.buildId
        patch.daemonSyncStatus = 'installing'
        patch.daemonLastError = null
        patch.daemonUpgradeAttemptedAt = at
        result = {
          action: 'install',
          buildId: plan.buildId,
          path: plan.path,
          sha256: plan.sha256,
        }
      } else {
        // 未到期 / 第 1 轮非空闲 / 在途已满 / 制品不可服务：都不写目标，避免必然失败与失败记录。
        result = { action: 'none' }
      }
    }
    await tx.update(computers).set(patch).where(eq(computers.id, principal.computerId))
    return result
  })
}

/** 自动升级第 1 轮视为「忙」的会话状态：正在准备、正在跑 turn、或跑后台任务。 */
const RUNNING_SESSION_STATUSES = ['preparing', 'turn_running', 'background_running']

type DbTransaction = Parameters<Parameters<ReturnType<typeof db>['transaction']>[0]>[0]

/** 这台机器上是否还有在跑的会话（自动升级第 1 轮只看空闲机器）。 */
async function hasRunningSession(tx: DbTransaction, computerId: number): Promise<boolean> {
  const [row] = await tx
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.computerId, computerId),
        eq(sessions.desiredState, 'active'),
        inArray(sessions.lastStatus, RUNNING_SESSION_STATUSES),
      ),
    )
    .limit(1)
  return row !== undefined
}

/** 在途（有目标、installing、窗口内 sync 过）的台数；失联超窗口的不占额度。 */
async function countInflightUpgrades(tx: DbTransaction, at: number): Promise<number> {
  const [row] = await tx
    .select({ value: count() })
    .from(computers)
    .where(
      and(
        isNull(computers.deletedAt),
        eq(computers.daemonSyncStatus, 'installing'),
        isNotNull(computers.daemonTargetBuildId),
        gte(computers.daemonLastSyncAt, at - INFLIGHT_STALE_MS),
      ),
    )
  return Number(row?.value ?? 0)
}

const computerUpgradeDaemon: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, buildId: z.string().min(1).optional() }), raw)
  const root = resolveServerArtifactsDir()
  const actor = await requireResourceActor(ctx)
  const auditActor = await requireAuditActor(ctx)
  // 事务内 return（而非 throw）才会提交；AlreadyUpToDate 的陈旧失败清理必须提交，所以先返回结果、提交后再抛错。
  const outcome = await db(ctx).transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(computers)
      .where(eq(computers.id, p.id))
      .for('update')
      .limit(1)
    if (!row) throw new RpcError('ComputerNotFound', '电脑不存在', { computerId: p.id })
    await assertComputerControl(tx, actor, p.id)
    if (row.daemonInstalledBuildId === null)
      throw new RpcError('ComputerNeverInstalled', '该电脑从未安装过接入器', { computerId: p.id })
    const buildId = p.buildId ?? listDaemonBuildIds(root)[0] ?? null
    if (buildId === null)
      throw new RpcError('DaemonArtifactMissing', '没有可用的接入器安装包', {
        computerId: p.id,
      })
    if (buildId === row.daemonInstalledBuildId) {
      // 目标已是当前版本：顺手清掉历史 failed，避免「重试→AlreadyUpToDate→仍旧失败」死循环。
      // 有 pending target 时不碰，避免把另一个已排队的升级取消掉。
      if (
        row.daemonTargetBuildId === null &&
        (row.daemonSyncStatus === 'failed' || row.daemonLastError !== null)
      )
        await tx
          .update(computers)
          .set({ daemonSyncStatus: 'ok', daemonLastError: null, updatedAt: now() })
          .where(eq(computers.id, p.id))
      return { accepted: false as const, computerId: p.id, buildId }
    }
    if (!resolveDaemonInstallPlan(root, buildId, canonicalComputerPlatform(row.platform), row.arch))
      throw new RpcError('DaemonArtifactMissing', '该电脑缺少接入器安装包', {
        computerId: p.id,
        buildId,
      })
    await tx
      .update(computers)
      .set({
        daemonTargetBuildId: buildId,
        daemonSyncStatus: 'installing',
        daemonLastError: null,
        // 手动下发也记尝试时间：否则手动降级会被下一次 sync 立刻升回。
        daemonUpgradeAttemptedAt: now(),
        updatedAt: now(),
      })
      .where(eq(computers.id, p.id))
    await recordAudit(tx, {
      action: 'computer/upgradeDaemon',
      targetType: 'computer',
      targetId: p.id,
      targetName: row.name,
      actor: auditActor,
      after: { targetBuildId: buildId, accepted: true },
      sourceIp: ctx.sourceIp ?? null,
      requestId: ctx.requestId,
    })
    return { accepted: true as const, buildId }
  })
  if (!outcome.accepted)
    throw new RpcError('AlreadyUpToDate', '接入器已是指定版本', {
      computerId: outcome.computerId,
      buildId: outcome.buildId,
    })
  return { accepted: true, buildId: outcome.buildId }
}

/**
 * 设备 SSH 公钥：只读状态与显式生成。
 *
 * 密钥只存在设备本机（~/.ssh/id_ed25519）；Server 不保存、不转发私钥，这里只做权限
 * 判定并转调设备端 RPC。生成是用户显式动作，不在状态读取里隐式生成。
 */
const GIT_KEY_PERMISSION_MESSAGE = '你没有权限查看这台电脑的 SSH 公钥'

const gitKeyStatusSchema = z.object({
  exists: z.boolean(),
  publicKey: z.string().optional(),
  fingerprint: z.string().optional(),
})

async function gitKeyTarget(ctx: Parameters<RpcHandler>[0], computerId: number) {
  const actor = await requireResourceActor(ctx)
  return assertComputerControl(sql(ctx), actor, computerId, GIT_KEY_PERMISSION_MESSAGE)
}

function rpcErrorFromDaemonForGitKey(error: unknown): never {
  if (error instanceof DaemonClientError) {
    if (error.code === 'ComputerOffline') throw new RpcError('ComputerOffline', '电脑离线')
    if (error.code === 'DaemonTimeout') throw new RpcError('DaemonTimeout', '电脑端响应超时')
    const data = error.data as { code?: unknown } | undefined
    if (data?.code === 'MethodNotFound')
      throw new RpcError('git_key_daemon_outdated', '电脑端版本过旧，请先升级接入器后再查看')
    throw new RpcError('git_key_daemon_failed', `电脑端操作失败：${error.message}`)
  }
  throw error
}

/** 只读路径：Agent 读自己所在的电脑只校验存在；其他电脑仍按 owner/超管。写接口继续用 gitKeyTarget。 */
async function gitKeyReadTarget(ctx: Parameters<RpcHandler>[0], computerId: number): Promise<void> {
  if (ctx.agentPrincipal?.computerId === computerId) {
    await assertComputer(sql(ctx), computerId)
    return
  }
  await gitKeyTarget(ctx, computerId)
}

const gitKeyStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  await gitKeyReadTarget(ctx, p.computerId)
  try {
    return await ctx.deps.daemonClient.transient(
      p.computerId,
      'gitKey/status',
      {},
      gitKeyStatusSchema,
      ctx.requestId,
    )
  } catch (error) {
    rpcErrorFromDaemonForGitKey(error)
  }
}

const gitKeyGenerate: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  await gitKeyTarget(ctx, p.computerId)
  try {
    return await ctx.deps.daemonClient.transient(
      p.computerId,
      'gitKey/generate',
      {},
      gitKeyStatusSchema,
      ctx.requestId,
    )
  } catch (error) {
    rpcErrorFromDaemonForGitKey(error)
  }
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
    'daemon/computer/prepareInstallConfig': prepareInstallConfig,
    'daemon/computer/info': computerInfo,
    'daemon/desktop/sync': daemonDesktopSync,
    'computer/delete': computerDelete,
    'computer/gitKeyStatus': gitKeyStatus,
    'computer/gitKeyGenerate': gitKeyGenerate,
  }))
    register(method, handler)
}
