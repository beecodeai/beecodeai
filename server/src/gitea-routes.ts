import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { recordAuditStandalone, requireAuditActor } from './audit.js'
import { IdSchema, parse, type Register, sql } from './business-shared.js'
import { DaemonClientError } from './daemon-client.js'
import { type computers, users } from './db/schema.js'
import {
  normalizeGiteaBaseUrl,
  readGiteaConfig,
  readGiteaDeviceConnectionConfig,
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
import {
  assertComputerControl,
  assertHumanOrPrivileged,
  requireResourceActor,
} from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'

/**
 * 「Git 配置」页连接测试 + 设备 Gitea 身份三个 RPC。
 *
 * 失败浮出：不返回 {ok:false} 的 200 响应，直接抛 RpcError，和全局 errorText/诊断链一致。
 */

const GITEA_PERMISSION_MESSAGE = '你没有权限配置这台电脑的 Gitea 身份'
const GITEA_NOT_CONFIGURED_MESSAGE = '请先在系统管理 → Git 配置中完成 Gitea 配置'
const DAEMON_OUTDATED_MESSAGE = '电脑端版本过旧，请先升级 Daemon 后再配置'
const GITEA_CONFIGURE_DAEMON_TIMEOUT_MS = 120_000

const daemonConfigureResponse = z.object({
  ok: z.literal(true),
  configuredAt: z.number(),
  teaInstalled: z.boolean(),
  teaLoginConfigured: z.boolean(),
  gitIdentityConfigured: z.boolean(),
  warnings: z.array(z.string()),
})

const daemonStatusResponse = z.object({
  configured: z.boolean(),
  username: z.string().nullable().optional(),
  teaInstalled: z.boolean(),
  teaLoginConfigured: z.boolean(),
  gitIdentityConfigured: z.boolean(),
  warnings: z.array(z.string()),
})

const daemonClearResponse = z.object({
  ok: z.literal(true),
  netrcCleared: z.boolean(),
  teaLoginCleared: z.boolean(),
  warnings: z.array(z.string()),
})

function throwToRpc(error: unknown): never {
  if (error instanceof GiteaDeviceError) throw new RpcError(error.code, error.message)
  throw error
}

function daemonErrorMessage(error: unknown): string {
  if (error instanceof DaemonClientError) {
    const data = error.data as { code?: unknown } | undefined
    if (data?.code === 'MethodNotFound') return DAEMON_OUTDATED_MESSAGE
    return error.message
  }
  return error instanceof Error ? error.message : String(error)
}

function rpcErrorFromDaemon(error: unknown): never {
  if (error instanceof DaemonClientError) {
    if (error.code === 'ComputerOffline') throw new RpcError('ComputerOffline', '电脑离线')
    if (error.code === 'DaemonTimeout') throw new RpcError('DaemonTimeout', '电脑端响应超时')
    const data = error.data as { code?: unknown } | undefined
    if (data?.code === 'MethodNotFound')
      throw new RpcError('gitea_daemon_configure_failed', DAEMON_OUTDATED_MESSAGE)
    throw new RpcError('gitea_daemon_configure_failed', `写入电脑配置失败：${error.message}`)
  }
  throw error
}

/** 两道门：Human 放行；Agent 必须是特权执行者；再判设备 owner/超管。 */
async function giteaTarget(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
): Promise<typeof computers.$inferSelect> {
  await assertHumanOrPrivileged(ctx, GITEA_PERMISSION_MESSAGE)
  const actor = await requireResourceActor(ctx)
  return assertComputerControl(sql(ctx), actor, computerId, GITEA_PERMISSION_MESSAGE)
}

async function readOwner(
  ctx: Parameters<RpcHandler>[0],
  ownerUserId: number,
): Promise<{ displayName: string; email: string } | null> {
  const [owner] = await sql(ctx)
    .select({ displayName: users.displayName, email: users.email })
    .from(users)
    .where(eq(users.id, ownerUserId))
    .limit(1)
  return owner ? { displayName: owner.displayName, email: owner.email } : null
}

function configIncompleteMessage(missing: string[]): string {
  return `Git 配置不完整：缺${missing.map((label) => `「${label}」`).join('')}`
}

async function resolveGiteaUsername(
  baseUrl: string,
  serviceToken: string,
  sub: string,
): Promise<string> {
  try {
    const found = await findGiteaUser(baseUrl, serviceToken, sub, { stage: 'configure' })
    if (!found)
      throw new GiteaDeviceError('gitea_user_not_found', GITEA_DEVICE_MESSAGES.userNotFound)
    return found.username
  } catch (error) {
    throwToRpc(error)
  }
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

/** clear 的撤销阶段：无用户/无 token 视为无需撤销；其它错误按阶段码抛出。 */
async function revokeDeviceToken(
  baseUrl: string,
  serviceToken: string,
  ownerUserId: number,
  computerId: number,
  warnings: string[],
): Promise<{ username: string | null; tokenRevoked: boolean }> {
  const found = await findGiteaUser(baseUrl, serviceToken, String(ownerUserId), { stage: 'clear' })
  if (!found) {
    warnings.push('Gitea 用户不存在，无令牌可撤销')
    return { username: null, tokenRevoked: false }
  }
  let tokens: Array<{ id: number; name: string }>
  try {
    tokens = await listGiteaTokens(baseUrl, serviceToken, found.username, { stage: 'clear' })
  } catch (error) {
    if (error instanceof GiteaDeviceError && error.code === 'gitea_user_not_found') {
      warnings.push('Gitea 用户不存在，无令牌可撤销')
      return { username: found.username, tokenRevoked: false }
    }
    throw error
  }
  const tokenName = giteaDeviceTokenName(computerId)
  const matches = tokens.filter((entry) => entry.name === tokenName)
  let tokenRevoked = false
  for (const match of matches) {
    if (await deleteGiteaToken(baseUrl, serviceToken, found.username, match.id, { stage: 'clear' }))
      tokenRevoked = true
  }
  // 没删到（列表无匹配 token 或 DELETE 404）不算失败，但要如实提示，别让用户以为撤了。
  if (!tokenRevoked) warnings.push('Gitea 令牌已不存在')
  return { username: found.username, tokenRevoked }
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

const giteaConfigure: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const computer = await giteaTarget(ctx, p.computerId)
  const config = await readGiteaDeviceConnectionConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  if (!config.giteaUrl) throw new RpcError('gitea_not_configured', GITEA_NOT_CONFIGURED_MESSAGE)
  const issue = validateGiteaBaseUrl(config.giteaUrl)
  if (issue) throw new RpcError('gitea_config_incomplete', issue)
  if (!config.serviceToken)
    throw new RpcError('gitea_config_incomplete', configIncompleteMessage(config.missing))
  const baseUrl = normalizeGiteaBaseUrl(config.giteaUrl)
  const ownerUserId = Number(computer.ownerUserId)
  const owner = await readOwner(ctx, ownerUserId)
  if (!owner) throw new RpcError('AccountNotFound', '设备负责人账号不存在')
  const username = await resolveGiteaUsername(baseUrl, config.serviceToken, String(ownerUserId))
  const created = await rotateDeviceToken(
    baseUrl,
    config.serviceToken,
    username,
    giteaDeviceTokenName(p.computerId),
  ).catch(throwToRpc)
  let result: z.infer<typeof daemonConfigureResponse>
  try {
    result = await ctx.deps.daemonClient.transient(
      p.computerId,
      'gitea/configure',
      {
        giteaUrl: baseUrl,
        username,
        token: created.token,
        userName: owner.displayName,
        userEmail: owner.email,
      },
      daemonConfigureResponse,
      ctx.requestId,
      undefined,
      GITEA_CONFIGURE_DAEMON_TIMEOUT_MS,
    )
  } catch (error) {
    rpcErrorFromDaemon(error)
  }
  const actor = await requireAuditActor(ctx)
  await recordAuditStandalone(sql(ctx), {
    action: 'computer/giteaConfigure',
    targetType: 'computer',
    targetId: p.computerId,
    targetName: computer.name,
    actor,
    after: {
      username,
      computerId: p.computerId,
      teaInstalled: result.teaInstalled,
      teaLoginConfigured: result.teaLoginConfigured,
      gitIdentityConfigured: result.gitIdentityConfigured,
    },
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return {
    username,
    configuredAt: result.configuredAt,
    teaInstalled: result.teaInstalled,
    teaLoginConfigured: result.teaLoginConfigured,
    gitIdentityConfigured: result.gitIdentityConfigured,
    warnings: result.warnings,
  }
}

const giteaStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const computer = await giteaTarget(ctx, p.computerId)
  const config = await readGiteaDeviceConnectionConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  const issue = config.giteaUrl ? validateGiteaBaseUrl(config.giteaUrl) : null
  const baseUrl = config.giteaUrl && !issue ? normalizeGiteaBaseUrl(config.giteaUrl) : null
  const owner = await readOwner(ctx, Number(computer.ownerUserId))
  let result: z.infer<typeof daemonStatusResponse>
  try {
    result = await ctx.deps.daemonClient.transient(
      p.computerId,
      'gitea/status',
      {
        ...(baseUrl === null ? {} : { giteaUrl: baseUrl }),
        ...(owner ? { userName: owner.displayName, userEmail: owner.email } : {}),
      },
      daemonStatusResponse,
      ctx.requestId,
    )
  } catch (error) {
    rpcErrorFromDaemon(error)
  }
  return {
    configured: baseUrl !== null && result.configured,
    ...(result.username ? { username: result.username } : {}),
    teaInstalled: result.teaInstalled,
    teaLoginConfigured: baseUrl !== null && result.teaLoginConfigured,
    gitIdentityConfigured: result.gitIdentityConfigured,
    warnings: result.warnings,
  }
}

const giteaClear: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  const computer = await giteaTarget(ctx, p.computerId)
  const config = await readGiteaDeviceConnectionConfig(ctx.deps.db.orm, ctx.deps.secretBox)
  if (!config.giteaUrl) throw new RpcError('gitea_not_configured', GITEA_NOT_CONFIGURED_MESSAGE)
  const issue = validateGiteaBaseUrl(config.giteaUrl)
  if (issue) throw new RpcError('gitea_config_incomplete', issue)
  if (!config.serviceToken)
    throw new RpcError('gitea_config_incomplete', configIncompleteMessage(config.missing))
  const baseUrl = normalizeGiteaBaseUrl(config.giteaUrl)
  const warnings: string[] = []
  const revoked = await revokeDeviceToken(
    baseUrl,
    config.serviceToken,
    Number(computer.ownerUserId),
    p.computerId,
    warnings,
  ).catch(throwToRpc)
  // 撤销成功后本地阶段失败不抛：如实回报 deviceCleared=false，用户可重试。
  let deviceCleared = false
  try {
    const result = await ctx.deps.daemonClient.transient(
      p.computerId,
      'gitea/clear',
      { giteaUrl: baseUrl },
      daemonClearResponse,
      ctx.requestId,
    )
    deviceCleared = result.netrcCleared && result.teaLoginCleared
    warnings.push(...result.warnings)
    if (!deviceCleared) warnings.push('本机凭据未完全清除，请稍后重试')
  } catch (error) {
    warnings.push(`电脑端配置未清除：${daemonErrorMessage(error)}`)
  }
  const actor = await requireAuditActor(ctx)
  await recordAuditStandalone(sql(ctx), {
    action: 'computer/giteaClear',
    targetType: 'computer',
    targetId: p.computerId,
    targetName: computer.name,
    actor,
    after: {
      username: revoked.username,
      computerId: p.computerId,
      tokenRevoked: revoked.tokenRevoked,
      deviceCleared,
    },
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return { ok: true, tokenRevoked: revoked.tokenRevoked, deviceCleared, warnings }
}
export function registerGiteaRoutes(register: Register): void {
  for (const [method, handler] of Object.entries({
    'gitea/testConnection': testConnection,
    'computer/giteaConfigure': giteaConfigure,
    'computer/giteaStatus': giteaStatus,
    'computer/giteaClear': giteaClear,
  }))
    register(method, handler)
}
