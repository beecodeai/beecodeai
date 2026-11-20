import { and, count, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { accountToEmail } from './account-email.js'
import { recordAuditStandalone, requireAuditActor } from './audit.js'
import { assertComputer, IdSchema, parse, type Register, sql } from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import { computers, giteaSyncOutbox, repos, teams, users } from './db/schema.js'
import {
  normalizeGiteaBaseUrl,
  readGiteaConfig,
  readGiteaDeviceConnectionConfig,
  readGiteaOrgConfig,
  validateGiteaBaseUrl,
} from './gitea-config.js'
import { GiteaProbeError, testGiteaConnection } from './gitea-connection.js'
import {
  createGiteaToken,
  deleteGiteaToken,
  findGiteaUser,
  GITEA_DEVICE_MESSAGES,
  GITEA_DEVICE_TOKEN_SCOPES,
  GiteaDeviceError,
  giteaDeviceTokenName,
  listGiteaTokens,
} from './gitea-device.js'
import { ensureGiteaOrg, GiteaOrgError, probeGiteaOrg } from './gitea-org.js'
import { GITEA_SYNC_BUDGET_MS } from './gitea-repo.js'
import { preflightBuiltinGitea } from './gitea-sync.js'
import { enqueueGiteaSync, syncableLiveRepoPredicate } from './gitea-sync-outbox.js'
import { syncSelf as runSyncSelf } from './gitea-team-sync.js'
import { assertComputerControl, requireResourceActor } from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'

/**
 * 「Git 配置」页连接测试 + 设备 Gitea 身份三个 RPC。
 *
 * 设备 Gitea 三个接口同形返回 GiteaStatus：status 四态由 daemon 从设备事实唯一推导，
 * Server 不重算，只把 Server 侧失败（配置缺失 / Gitea 用户解析 / token 代建 / 撤销）
 * 合并进 messages。只有权限、入参、daemon 传输三类走 RPC error。
 */

const GITEA_PERMISSION_MESSAGE = '你没有权限配置这台电脑的 Gitea 身份'
const GITEA_NOT_CONFIGURED_MESSAGE = '请先在系统管理 → Git 配置中完成 Gitea 配置'
const DAEMON_OUTDATED_MESSAGE = '电脑端版本过旧，请先升级 Daemon 后再配置'
const GITEA_TOKEN_NOT_REVOKED_MESSAGE = '本机已清除，但 Gitea 远端令牌未撤销'

const giteaMessageSchema = z.object({
  level: z.enum(['info', 'warning', 'error']),
  code: z.string(),
  message: z.string(),
})

const giteaStatusSchema = z.object({
  status: z.enum(['not-configured', 'configuring', 'partial', 'ready']),
  giteaUsername: z.string().optional(),
  tea: z.enum(['missing', 'installed', 'loggedIn']),
  gitIdentity: z.enum(['unset', 'setOwner', 'setOther']),
  messages: z.array(giteaMessageSchema),
  step: z.enum(['queued', 'netrc', 'git-identity', 'tea-install', 'tea-login']).optional(),
})

type GiteaStatus = z.infer<typeof giteaStatusSchema>
type GiteaMessage = z.infer<typeof giteaMessageSchema>

function rpcErrorFromDaemon(error: unknown): never {
  if (error instanceof DaemonClientError) {
    if (error.code === 'ComputerOffline') throw new RpcError('ComputerOffline', '电脑离线')
    if (error.code === 'DaemonTimeout') throw new RpcError('DaemonTimeout', '电脑端响应超时')
    const data = error.data as { code?: unknown } | undefined
    if (data?.code === 'MethodNotFound')
      throw new RpcError('gitea_daemon_configure_failed', DAEMON_OUTDATED_MESSAGE)
    throw new RpcError('gitea_daemon_configure_failed', `电脑端操作失败：${error.message}`)
  }
  throw error
}

/** 合并 Server 侧消息；error 只保留最近一条，排序 error → warning → info。 */
function mergeServerMessage(base: GiteaStatus, message: GiteaMessage): GiteaStatus {
  const kept =
    message.level === 'error'
      ? base.messages.filter((entry) => entry.level !== 'error')
      : base.messages
  const byCode = new Map<string, GiteaMessage>()
  for (const entry of [...kept, message]) byCode.set(entry.code, entry)
  const order: Record<GiteaMessage['level'], number> = { error: 0, warning: 1, info: 2 }
  return {
    ...base,
    messages: [...byCode.values()].sort((a, b) => order[a.level] - order[b.level]),
  }
}

/** Human 放行；Agent 的特权门由 METHOD_POLICY 的 gate 在 Router 判；这里只判设备 owner/超管。 */
async function giteaTarget(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
): Promise<Omit<typeof computers.$inferSelect, 'computerToken'>> {
  const actor = await requireResourceActor(ctx)
  return assertComputerControl(sql(ctx), actor, computerId, GITEA_PERMISSION_MESSAGE)
}

/** 只读路径：Agent 读自己所在的电脑只校验存在；其他电脑仍按 owner/超管。写接口继续用 giteaTarget。 */
async function giteaReadTarget(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
): Promise<Omit<typeof computers.$inferSelect, 'computerToken'>> {
  if (ctx.agentPrincipal?.computerId === computerId)
    return (await assertComputer(sql(ctx), computerId)) as Omit<
      typeof computers.$inferSelect,
      'computerToken'
    >
  return giteaTarget(ctx, computerId)
}

async function readOwner(
  ctx: Parameters<RpcHandler>[0],
  ownerUserId: number,
): Promise<{ displayName: string; account: string } | null> {
  const [owner] = await sql(ctx)
    .select({ displayName: users.displayName, account: users.account })
    .from(users)
    .where(eq(users.id, ownerUserId))
    .limit(1)
  return owner ? { displayName: owner.displayName, account: owner.account } : null
}

function configIncompleteMessage(missing: string[]): string {
  return `Git 配置不完整：缺${missing.map((label) => `「${label}」`).join('')}`
}

async function callDaemonStatus(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
  giteaUrl: string | null,
  owner: { displayName: string; account: string } | null,
): Promise<GiteaStatus> {
  return ctx.deps.daemonClient.transient(
    computerId,
    'gitea/status',
    {
      ...(giteaUrl ? { giteaUrl } : {}),
      ...(owner
        ? { gitUserName: owner.displayName, gitUserEmail: accountToEmail(owner.account) }
        : {}),
    },
    giteaStatusSchema,
    ctx.requestId,
  )
}

async function auditGiteaConfigure(
  ctx: Parameters<RpcHandler>[0],
  computer: Omit<typeof computers.$inferSelect, 'computerToken'>,
  computerId: number,
  status: GiteaStatus,
): Promise<void> {
  const actor = await requireAuditActor(ctx)
  await recordAuditStandalone(sql(ctx), {
    action: 'computer/giteaConfigure',
    targetType: 'computer',
    targetId: computerId,
    targetName: computer.name,
    actor,
    after: {
      computerId,
      ...(status.giteaUsername ? { giteaUsername: status.giteaUsername } : {}),
      status: status.status,
      ...(status.step ? { step: status.step } : {}),
      messages: status.messages.map((entry) => `${entry.level}:${entry.code}`),
    },
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
}

async function auditGiteaClear(
  ctx: Parameters<RpcHandler>[0],
  computer: Omit<typeof computers.$inferSelect, 'computerToken'>,
  computerId: number,
  status: GiteaStatus,
): Promise<void> {
  const actor = await requireAuditActor(ctx)
  await recordAuditStandalone(sql(ctx), {
    action: 'computer/giteaClear',
    targetType: 'computer',
    targetId: computerId,
    targetName: computer.name,
    actor,
    after: {
      computerId,
      ...(status.giteaUsername ? { giteaUsername: status.giteaUsername } : {}),
      status: status.status,
      messages: status.messages.map((entry) => `${entry.level}:${entry.code}`),
    },
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
}

async function resolveGiteaUsername(
  baseUrl: string,
  serviceToken: string,
  sub: string,
): Promise<string> {
  const found = await findGiteaUser(baseUrl, serviceToken, sub, { stage: 'configure' })
  if (!found) throw new GiteaDeviceError('gitea_user_not_found', GITEA_DEVICE_MESSAGES.userNotFound)
  return found.username
}

/** 先删同名旧 token 再建新（幂等轮换）；secret 只在返回中出现一次。 */
async function rotateDeviceToken(
  baseUrl: string,
  serviceToken: string,
  username: string,
  tokenName: string,
): Promise<{ token: string }> {
  const tokens = await listGiteaTokens(baseUrl, serviceToken, username, { stage: 'configure' })
  for (const token of tokens.filter((entry) => entry.name === tokenName))
    await deleteGiteaToken(baseUrl, serviceToken, username, token.id, { stage: 'configure' })
  return createGiteaToken(baseUrl, serviceToken, username, tokenName, GITEA_DEVICE_TOKEN_SCOPES)
}

type RevokeOutcome = 'revoked' | 'absent' | 'failed'

/** clear 的远端撤销：无用户 / 无 token / DELETE 404 都算已撤销；其余失败带原因。 */
async function revokeDeviceToken(
  baseUrl: string,
  serviceToken: string,
  ownerUserId: number,
  computerId: number,
): Promise<{ username: string | null; outcome: RevokeOutcome; message?: string }> {
  let found: { username: string } | null
  try {
    found = await findGiteaUser(baseUrl, serviceToken, String(ownerUserId), { stage: 'clear' })
  } catch (error) {
    if (error instanceof GiteaDeviceError)
      return { username: null, outcome: 'failed', message: error.message }
    throw error
  }
  if (!found) return { username: null, outcome: 'absent' }

  let tokens: Array<{ id: number; name: string }>
  try {
    tokens = await listGiteaTokens(baseUrl, serviceToken, found.username, { stage: 'clear' })
  } catch (error) {
    if (error instanceof GiteaDeviceError && error.code === 'gitea_user_not_found')
      return { username: found.username, outcome: 'absent' }
    if (error instanceof GiteaDeviceError)
      return { username: found.username, outcome: 'failed', message: error.message }
    throw error
  }
  const matches = tokens.filter((entry) => entry.name === giteaDeviceTokenName(computerId))
  if (matches.length === 0) return { username: found.username, outcome: 'absent' }
  let revoked = false
  try {
    for (const match of matches) {
      const deleted = await deleteGiteaToken(baseUrl, serviceToken, found.username, match.id, {
        stage: 'clear',
      })
      if (deleted) revoked = true
    }
  } catch (error) {
    if (error instanceof GiteaDeviceError)
      return { username: found.username, outcome: 'failed', message: error.message }
    throw error
  }
  return { username: found.username, outcome: revoked ? 'revoked' : 'absent' }
}

const testConnection: RpcHandler = async (ctx) => {
  const { values, missing } = await readGiteaConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  if (missing.length > 0)
    throw new RpcError(
      'gitea_config_incomplete',
      `Git 配置不完整：请填写${missing.map((label) => `「${label}」`).join('')}`,
    )
  const issue = validateGiteaBaseUrl(values.giteaUrl)
  if (issue) throw new RpcError('gitea_config_incomplete', issue)
  try {
    return await testGiteaConnection(normalizeGiteaBaseUrl(values.giteaUrl), values.serviceToken)
  } catch (error) {
    if (error instanceof GiteaProbeError) throw new RpcError(error.code, error.message)
    throw error
  }
}

/**
 * 组织检查：只读。失败不抛业务错误，返回状态让页面渲染「未配置 / 无法连接 / 令牌无效」。
 * 超管鉴权由 METHOD_POLICY 的 superadmin 档完成。
 */
const orgStatus: RpcHandler = async (ctx) => {
  const config = await readGiteaOrgConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  return probeGiteaOrg(config)
}

/** 组织初始化：动作接口，失败抛稳定错误码；成功返回与 orgStatus 同形的状态 + created。 */
const ensureOrg: RpcHandler = async (ctx) => {
  const config = await readGiteaOrgConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  try {
    const result = await ensureGiteaOrg(config)
    // RPC 合同：与 orgStatus 同形 + created（不嵌套 snapshot）。
    return { ...result.snapshot, created: result.created }
  } catch (error) {
    if (error instanceof GiteaOrgError) {
      // 诊断详情只进日志，不进 RPC message（界面主文案不说 HTTP / required scope）。
      if (error.detail)
        console.warn('[gitea] 组织初始化失败', { code: error.code, detail: error.detail })
      throw new RpcError(error.code, error.message)
    }
    throw error
  }
}

const giteaConfigure: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const computer = await giteaTarget(ctx, p.computerId)
  const config = await readGiteaDeviceConnectionConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  const ownerUserId = Number(computer.ownerUserId)
  const owner = await readOwner(ctx, ownerUserId)
  if (!owner) throw new RpcError('AccountNotFound', '电脑所有者账号不存在')
  const issue = config.giteaUrl ? validateGiteaBaseUrl(config.giteaUrl) : null
  const baseUrl = config.giteaUrl && !issue ? normalizeGiteaBaseUrl(config.giteaUrl) : null

  let snapshot: GiteaStatus
  try {
    snapshot = await callDaemonStatus(ctx, p.computerId, baseUrl, owner)
  } catch (error) {
    rpcErrorFromDaemon(error)
  }
  // 已有配置任务在跑：直接返回当前 step，不轮换 token、不再触发 configure。
  if (snapshot.status === 'configuring') return snapshot

  if (!config.giteaUrl) {
    const result = mergeServerMessage(snapshot, {
      level: 'error',
      code: 'gitea_not_configured',
      message: GITEA_NOT_CONFIGURED_MESSAGE,
    })
    await auditGiteaConfigure(ctx, computer, p.computerId, result)
    return result
  }
  if (issue || !baseUrl) {
    const result = mergeServerMessage(snapshot, {
      level: 'error',
      code: 'gitea_config_incomplete',
      message: issue ?? 'Gitea 地址非法',
    })
    await auditGiteaConfigure(ctx, computer, p.computerId, result)
    return result
  }
  if (!config.serviceToken) {
    const result = mergeServerMessage(snapshot, {
      level: 'error',
      code: 'gitea_config_incomplete',
      message: configIncompleteMessage(config.missing),
    })
    await auditGiteaConfigure(ctx, computer, p.computerId, result)
    return result
  }

  let username: string
  try {
    username = await resolveGiteaUsername(baseUrl, config.serviceToken, String(ownerUserId))
  } catch (error) {
    if (error instanceof GiteaDeviceError) {
      const result = mergeServerMessage(snapshot, {
        level: 'error',
        code: error.code,
        message: error.message,
      })
      await auditGiteaConfigure(ctx, computer, p.computerId, result)
      return result
    }
    throw error
  }

  let created: { token: string }
  try {
    created = await rotateDeviceToken(
      baseUrl,
      config.serviceToken,
      username,
      giteaDeviceTokenName(p.computerId),
    )
  } catch (error) {
    if (error instanceof GiteaDeviceError) {
      const result = mergeServerMessage(snapshot, {
        level: 'error',
        code: error.code,
        message: error.message,
      })
      await auditGiteaConfigure(ctx, computer, p.computerId, result)
      return result
    }
    throw error
  }

  let result: GiteaStatus
  try {
    result = await ctx.deps.daemonClient.transient(
      p.computerId,
      'gitea/configure',
      {
        giteaUrl: baseUrl,
        giteaUsername: username,
        token: created.token,
        gitUserName: owner.displayName,
        gitUserEmail: accountToEmail(owner.account),
      },
      giteaStatusSchema,
      ctx.requestId,
    )
  } catch (error) {
    rpcErrorFromDaemon(error)
  }
  await auditGiteaConfigure(ctx, computer, p.computerId, result)
  return result
}

const giteaStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const computer = await giteaReadTarget(ctx, p.computerId)
  const config = await readGiteaDeviceConnectionConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  const issue = config.giteaUrl ? validateGiteaBaseUrl(config.giteaUrl) : null
  const baseUrl = config.giteaUrl && !issue ? normalizeGiteaBaseUrl(config.giteaUrl) : null
  const owner = await readOwner(ctx, Number(computer.ownerUserId))
  try {
    return await callDaemonStatus(ctx, p.computerId, baseUrl, owner)
  } catch (error) {
    rpcErrorFromDaemon(error)
  }
}

const giteaClear: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const computer = await giteaTarget(ctx, p.computerId)
  const config = await readGiteaDeviceConnectionConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  const ownerUserId = Number(computer.ownerUserId)
  const owner = await readOwner(ctx, ownerUserId)
  const issue = config.giteaUrl ? validateGiteaBaseUrl(config.giteaUrl) : null
  const baseUrl = config.giteaUrl && !issue ? normalizeGiteaBaseUrl(config.giteaUrl) : null

  if (!baseUrl) {
    let snapshot: GiteaStatus
    try {
      snapshot = await callDaemonStatus(ctx, p.computerId, null, owner)
    } catch (error) {
      rpcErrorFromDaemon(error)
    }
    const result = mergeServerMessage(snapshot, {
      level: 'error',
      code: config.giteaUrl ? 'gitea_config_incomplete' : 'gitea_not_configured',
      message: config.giteaUrl ? (issue ?? 'Gitea 地址非法') : GITEA_NOT_CONFIGURED_MESSAGE,
    })
    await auditGiteaClear(ctx, computer, p.computerId, result)
    return result
  }

  let base: GiteaStatus
  try {
    base = await ctx.deps.daemonClient.transient(
      p.computerId,
      'gitea/clear',
      {
        giteaUrl: baseUrl,
        ...(owner
          ? { gitUserName: owner.displayName, gitUserEmail: accountToEmail(owner.account) }
          : {}),
      },
      giteaStatusSchema,
      ctx.requestId,
    )
  } catch (error) {
    rpcErrorFromDaemon(error)
  }
  // 本机没清干净：跳过远端撤销，避免「本机仍持凭据、远端已失效」。
  if (base.messages.some((entry) => entry.code === 'gitea_device_not_cleared')) {
    await auditGiteaClear(ctx, computer, p.computerId, base)
    return base
  }

  let result = base
  if (!config.serviceToken) {
    result = mergeServerMessage(base, {
      level: 'warning',
      code: 'gitea_token_not_revoked',
      message: `${GITEA_TOKEN_NOT_REVOKED_MESSAGE}：缺少服务令牌`,
    })
  } else {
    try {
      const revoked = await revokeDeviceToken(
        baseUrl,
        config.serviceToken,
        ownerUserId,
        p.computerId,
      )
      if (revoked.outcome === 'failed')
        result = mergeServerMessage(base, {
          level: 'warning',
          code: 'gitea_token_not_revoked',
          message: `${GITEA_TOKEN_NOT_REVOKED_MESSAGE}：${revoked.message ?? '撤销失败'}`,
        })
    } catch (error) {
      if (error instanceof GiteaDeviceError)
        result = mergeServerMessage(base, {
          level: 'warning',
          code: 'gitea_token_not_revoked',
          message: `${GITEA_TOKEN_NOT_REVOKED_MESSAGE}：${error.message}`,
        })
      else throw error
    }
  }

  await auditGiteaClear(ctx, computer, p.computerId, result)
  return result
}

const syncSelf: RpcHandler = async (ctx, raw) => {
  parse(z.object({}), raw)
  const principal = ctx.humanPrincipal
  if (!principal) throw new RpcError('AuthenticationRequired', '需要用户账号登录')
  return await runSyncSelf(ctx.deps.db.orm, ctx.deps.secretBox, principal.userId, {
    deadline: Date.now() + 20_000,
  })
}

/** 超管：只读同步状态；不调 Gitea，不返回仓库被删的错误（它留在对象自己身上）。 */
const syncStatus: RpcHandler = async (ctx) => {
  const orm = sql(ctx)
  const config = await readGiteaOrgConfig(orm, ctx.deps.secretBox)
  const configured = config.missing.length === 0 && validateGiteaBaseUrl(config.giteaUrl) === null
  const [pending] = await orm.select({ n: count() }).from(giteaSyncOutbox)
  const [retrying] = await orm
    .select({ n: count() })
    .from(giteaSyncOutbox)
    .where(isNotNull(giteaSyncOutbox.lastError))
  const rows = await orm
    .select()
    .from(giteaSyncOutbox)
    .where(isNotNull(giteaSyncOutbox.lastError))
    .orderBy(desc(giteaSyncOutbox.updatedAt), desc(giteaSyncOutbox.id))
    .limit(5)

  const ids = {
    user: new Set<number>(),
    computer: new Set<number>(),
    team: new Set<number>(),
    repo: new Set<number>(),
  }
  for (const row of rows) {
    const kind = row.targetKind as 'user' | 'computer' | 'team' | 'repo'
    if (kind in ids) ids[kind].add(Number(row.targetId))
  }
  const names = new Map<string, string>()
  const put = (kind: string, id: number, name: string) => names.set(kind + ':' + String(id), name)
  if (ids.user.size > 0) {
    const found = await orm
      .select({ id: users.id, name: users.displayName })
      .from(users)
      .where(inArray(users.id, [...ids.user]))
    for (const row of found) put('user', Number(row.id), String(row.name))
  }
  if (ids.computer.size > 0) {
    const found = await orm
      .select({ id: computers.id, name: computers.name })
      .from(computers)
      .where(inArray(computers.id, [...ids.computer]))
    for (const row of found) put('computer', Number(row.id), String(row.name))
  }
  if (ids.team.size > 0) {
    const found = await orm
      .select({ id: teams.id, name: teams.name })
      .from(teams)
      .where(inArray(teams.id, [...ids.team]))
    for (const row of found) put('team', Number(row.id), String(row.name))
  }
  if (ids.repo.size > 0) {
    const found = await orm
      .select({ id: repos.id, name: repos.name })
      .from(repos)
      .where(inArray(repos.id, [...ids.repo]))
    for (const row of found) put('repo', Number(row.id), String(row.name))
  }

  return {
    configured,
    pendingCount: Number(pending?.n ?? 0),
    retryingCount: Number(retrying?.n ?? 0),
    recentErrors: rows.map((row) => {
      const kind = row.targetKind as 'user' | 'computer' | 'team' | 'repo'
      const id = Number(row.targetId)
      return {
        kind,
        name: names.get(kind + ':' + String(id)) ?? '#' + String(id),
        error: row.lastError ?? '',
      }
    }),
  }
}

/** 超管：显式一次性登记全部存量；先预检，失败不登记任何行。 */
const syncAll: RpcHandler = async (ctx) => {
  const orm = sql(ctx)
  await preflightBuiltinGitea(orm, ctx.deps.secretBox, Date.now() + GITEA_SYNC_BUDGET_MS)
  const start = Date.now()
  const totals = { users: 0, computers: 0, teams: 0, repos: 0 }
  await orm.transaction(async (tx) => {
    let slot = 0
    const enqueue = async (kind: 'user' | 'computer' | 'team' | 'repo', id: number) => {
      await enqueueGiteaSync(tx, kind, id, { availableAt: start + slot * 200 })
      slot += 1
    }

    const userRows = await tx.select({ id: users.id }).from(users)
    for (const row of userRows) {
      await enqueue('user', Number(row.id))
      totals.users += 1
    }

    const computerRows = await tx
      .select({ id: computers.id })
      .from(computers)
      .where(isNotNull(computers.deletedAt))
    for (const row of computerRows) {
      await enqueue('computer', Number(row.id))
      totals.computers += 1
    }

    const teamIds = new Set<number>()
    const deletedTeams = await tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(isNotNull(teams.deletedAt), isNotNull(teams.giteaTeamId)))
    for (const row of deletedTeams) teamIds.add(Number(row.id))
    const liveTeams = await tx
      .select({ id: teams.id, teamId: teams.giteaTeamId, error: teams.giteaSyncError })
      .from(teams)
      .where(and(isNull(teams.deletedAt), eq(teams.isSystem, false)))
    const liveRepoTeams = await tx
      .select({ teamId: repos.teamId })
      .from(repos)
      .where(and(isNull(repos.deletedAt), eq(repos.repoType, 'builtin_gitea')))
    const withLiveRepo = new Set(liveRepoTeams.map((row) => Number(row.teamId)))
    for (const row of liveTeams) {
      const id = Number(row.id)
      if (row.teamId !== null || row.error !== null || withLiveRepo.has(id)) teamIds.add(id)
    }
    for (const id of teamIds) {
      await enqueue('team', id)
      totals.teams += 1
    }

    const deletedRepos = await tx
      .select({ id: repos.id })
      .from(repos)
      .where(
        and(
          isNotNull(repos.deletedAt),
          eq(repos.repoType, 'builtin_gitea'),
          isNotNull(repos.giteaRepoName),
        ),
      )
    for (const row of deletedRepos) {
      await enqueue('repo', Number(row.id))
      totals.repos += 1
    }
    const liveRepos = await tx
      .select({ id: repos.id })
      .from(repos)
      .where(
        and(
          isNull(repos.deletedAt),
          eq(repos.repoType, 'builtin_gitea'),
          syncableLiveRepoPredicate(),
        ),
      )
    for (const row of liveRepos) {
      await enqueue('repo', Number(row.id))
      totals.repos += 1
    }
  })
  return totals
}

export function registerGiteaRoutes(register: Register): void {
  for (const [method, handler] of Object.entries({
    'gitea/testConnection': testConnection,
    'gitea/orgStatus': orgStatus,
    'gitea/ensureOrg': ensureOrg,
    'gitea/syncStatus': syncStatus,
    'gitea/syncAll': syncAll,
    'gitea/syncSelf': syncSelf,
    'computer/giteaConfigure': giteaConfigure,
    'computer/giteaStatus': giteaStatus,
    'computer/giteaClear': giteaClear,
  }))
    register(method, handler)
}
