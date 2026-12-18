import { and, eq, inArray, isNull } from 'drizzle-orm'
import { z } from 'zod'
import { runAgentSelfTest } from './agent-self-test.js'
import { recordAuditStandalone, requireAuditActor } from './audit.js'
import { isCanonicalBuildId } from './build-id-format.js'
import {
  assertComputer,
  IdSchema,
  NullableHttpUrlSchema,
  parse,
  type Register,
  sql,
} from './business-shared.js'
import { readCloudManifest } from './cloud-manifest.js'
import {
  recordEngineStates,
  recordModelTestStatus,
  toEngineStates,
} from './computer-observations.js'
import { canonicalComputerPlatform } from './computer-platform.js'
import { listDaemonBuildIds, resolveServerArtifactsDir } from './daemon-artifacts.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import { agents, computers, modelProviders, sessions, tasks } from './db/schema.js'
import {
  assertAgentControl,
  assertComputerControl,
  requireResourceActor,
} from './resource-access.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { SECRET_AAD } from './secret-fields.js'
import { taskRepoNotDeleted } from './task-visibility.js'
import {
  agentModelOptionsResponse,
  agentSelfTestResponse,
  antigravityAuthCancelResponse,
  antigravityAuthLogoutResponse,
  antigravityAuthStartResponse,
  antigravityAuthSubmitCodeResponse,
  ccusageStatusResponse,
  codeBuddyAuthCancelResponse,
  codeBuddyAuthLogoutResponse,
  codeBuddyAuthStartResponse,
  codeBuddyAuthStatusResponse,
  contextUsageResponse,
  dependencyInstallParams,
  dependencyInstallResponse,
  gitStatusResponse,
  interruptResponse,
  performanceListResponse,
  performanceSummaryResponse,
  providerSelfTestResponse,
  resourceResponse,
  runtimeCredentialClientResponse,
  runtimeCredentialResponse,
  runtimeInfoClientResponse,
  runtimeInfoResponse,
  runtimeProbeClientResponse,
  runtimeProbeResponse,
  sessionRuntimeInfoResponse,
  sessionStatusResponse,
  toolInstallResponse,
  usageResponse,
} from './transient-schemas.js'

type Target = { computerId: number; instanceId?: string; name?: string }
async function computerTarget(ctx: Parameters<RpcHandler>[0], computerId: number): Promise<Target> {
  const row = await assertComputer(sql(ctx), computerId)
  if (row.tokenHash === null) throw new RpcError('ComputerOffline', '电脑未注册', { computerId })
  return {
    computerId,
    ...(typeof row.name === 'string' ? { name: row.name } : {}),
    ...(row.instanceId ? { instanceId: String(row.instanceId) } : {}),
  }
}
/**
 * 控制类/设备内省读的目标：先判 owner/超管（软删=删除 -> 404），再判可达性。
 * 非 owner × 离线 -> 403（不是 ComputerOffline）。
 */
async function controlComputerTarget(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
): Promise<Target> {
  await assertComputerControl(sql(ctx), await requireResourceActor(ctx), computerId)
  return computerTarget(ctx, computerId)
}

/**
 * 读路径：Agent 读自己所在的电脑只校验存在，不再要求 owner（任务负责人 ≠ 电脑 owner 时也要能读）。
 * 写路径继续用 controlComputerTarget，旁路不外溢。
 */
async function readComputerTarget(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
): Promise<Target> {
  const orm = sql(ctx)
  if (ctx.agentPrincipal?.computerId === computerId) await assertComputer(orm, computerId)
  else await assertComputerControl(orm, await requireResourceActor(ctx), computerId)
  return computerTarget(ctx, computerId)
}
async function sessionTarget(ctx: Parameters<RpcHandler>[0], sessionId: number): Promise<Target> {
  const [row] = await sql(ctx)
    .select({
      computerId: sessions.computerId,
      tokenHash: computers.tokenHash,
      deletedAt: computers.deletedAt,
    })
    .from(sessions)
    .innerJoin(computers, eq(computers.id, sessions.computerId))
    .where(eq(sessions.id, sessionId))
  if (!row) throw new RpcError('SessionNotFound', '对话不存在', { sessionId })
  if (row.deletedAt !== null)
    throw new RpcError('ComputerDeleted', '电脑已删除', {
      computerId: row.computerId,
    })
  if (!row.tokenHash)
    throw new RpcError('ComputerOffline', '电脑未注册', {
      computerId: row.computerId,
    })
  return { computerId: row.computerId }
}

async function call<T>(
  ctx: Parameters<RpcHandler>[0],
  target: Target,
  action: string,
  body: unknown,
  schema: z.ZodType<T>,
  timeoutMs?: number,
) {
  try {
    return await ctx.deps.daemonClient.transient(
      target.computerId,
      action,
      body,
      schema,
      ctx.requestId,
      undefined,
      timeoutMs,
    )
  } catch (error) {
    rethrowDaemonError(error)
  }
}
function rethrowDaemonError(error: unknown): never {
  if (!(error instanceof DaemonClientError)) throw error
  const rpcError = daemonRpcError(error)
  if (rpcError) throw rpcError
  if (error.code === 'ComputerOffline')
    throw new RpcError('ComputerOffline', error.message, error.data)
  if (error.code === 'InvalidDaemonResponse')
    throw new RpcError('InvalidDaemonResponse', error.message, error.data)
  throw new RpcError('OutcomeUnknown', '接入器操作结果未知')
}
const computerStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  const row = await assertComputer(sql(ctx), p.id)
  const versions = listDaemonBuildIds(resolveServerArtifactsDir())
  const latestBuildId = versions[0] ?? null
  const installedBuildId =
    row.daemonInstalledBuildId === null ? null : String(row.daemonInstalledBuildId)
  const registered = row.tokenHash !== null
  const registeredInstanceId = typeof row.instanceId === 'string' ? row.instanceId : null

  // online 由经传输（生产为反向隧道）的就绪 probe 判定；buildId 经 daemon/status 读取。
  let online = false
  let instanceId: string | undefined
  let buildId: string | undefined
  if (registered && registeredInstanceId !== null) {
    try {
      await ctx.deps.daemonClient.verify(
        p.id,
        { computerId: p.id, instanceId: registeredInstanceId },
        ctx.requestId,
      )
      online = true
      instanceId = registeredInstanceId
      try {
        const result = await ctx.deps.daemonClient.daemonStatus(p.id, ctx.requestId)
        if (typeof result.buildId === 'string' && isCanonicalBuildId(result.buildId))
          buildId = result.buildId
      } catch {
        // Daemon 可达但状态暂不可读：online 仍为 true，仅缺运行版本。
      }
    } catch {
      online = false
    }
  }

  return {
    ok: true,
    computerId: p.id,
    online,
    ...(instanceId === undefined ? {} : { instanceId }),
    ...(buildId === undefined ? {} : { buildId }),
    installedBuildId,
    latestBuildId,
    versions,
    upToDate: installedBuildId !== null && installedBuildId === latestBuildId,
    platform: canonicalComputerPlatform(typeof row.platform === 'string' ? row.platform : null),
    arch: row.arch === null ? null : String(row.arch),
    syncStatus: row.daemonSyncStatus === null ? null : String(row.daemonSyncStatus),
    lastError: row.daemonLastError === null ? null : String(row.daemonLastError),
    lastSyncAt: row.daemonLastSyncAt === null ? null : Number(row.daemonLastSyncAt),
  }
}
const computerSkillList: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  return call(
    ctx,
    await readComputerTarget(ctx, p.id),
    'skill/list',
    {},
    z.object({
      items: z.array(
        z.object({
          name: z.string(),
          description: z.string().nullable(),
        }),
      ),
    }),
  )
}
const computerSkillRead: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, skillName: z.string().min(1).max(200) }), raw)
  const target = await readComputerTarget(ctx, p.id)
  try {
    const response = await ctx.deps.daemonClient.stream(
      target.computerId,
      'skill/read',
      { skillName: p.skillName },
      ctx.requestId,
    )
    const sizeHeader = response.headers.get('content-length')
    const sizeBytes = Number(sizeHeader)
    if (
      !response.body ||
      sizeHeader === null ||
      !Number.isSafeInteger(sizeBytes) ||
      sizeBytes < 0
    ) {
      // 丢弃非法技能响应体：cancel 失败只可能是该流自身的终止原因，对外结果固定是下面的 InvalidDaemonResponse。
      await response.body?.cancel().catch(() => undefined)
      throw new RpcError('InvalidDaemonResponse', '接入器返回了无效的技能响应头')
    }
    return {
      kind: 'binary',
      stream: response.body,
      sizeBytes,
      filename: 'SKILL.md',
      mediaType: 'text/markdown',
    }
  } catch (error) {
    rethrowDaemonError(error)
  }
}
const computerResource: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema }), raw)
  return call(ctx, await readComputerTarget(ctx, p.id), 'runtime/resource', {}, resourceResponse)
}
const computerRuntimeInfo: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({ id: IdSchema, view: z.enum(['status', 'manage', 'engines']).optional() }),
    raw,
  )
  const target = await readComputerTarget(ctx, p.id)
  // 云端下发的引擎顺序/兼容范围随请求带给 daemon；没有暂存就不传，daemon 保持现状。
  const manifest = await readCloudManifest(ctx.deps.db.orm)
  const report = await call(
    ctx,
    target,
    'runtime/runtimeInfo',
    {
      // 不传 view 时保持原样，旧 daemon 收到空参数照旧走 manage
      ...(p.view === undefined ? {} : { view: p.view }),
      ...(manifest !== null && manifest.engines.length > 0 ? { engines: manifest.engines } : {}),
    },
    runtimeInfoResponse,
    p.view === 'engines' ? 8_000 : undefined,
  )
  const result = runtimeInfoClientResponse.parse(report)
  // 只写完整快照：status/engines 是少字段视图，写进去会把 manage 的完整观测覆盖掉。
  if (p.view === undefined || p.view === 'manage')
    await recordEngineStates(ctx.deps.db, target.computerId, toEngineStates(result.items))
  return result
}
const computerRuntimeCredential: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, runtimeType: z.string().min(1) }), raw)
  const report = await call(
    ctx,
    await controlComputerTarget(ctx, p.id),
    'runtime/credential',
    { runtimeType: p.runtimeType },
    runtimeCredentialResponse,
    8_000,
  )
  return runtimeCredentialClientResponse.parse(report)
}
const computerRuntimeProbe: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      id: IdSchema,
      runtimeType: z.enum(['codex', 'claude', 'codebuddy', 'antigravity']),
    }),
    raw,
  )
  const target = await controlComputerTarget(ctx, p.id)
  const report = await call(
    ctx,
    target,
    'runtime/probe',
    { runtimeType: p.runtimeType },
    runtimeProbeResponse,
    25_000,
  )
  const result = runtimeProbeClientResponse.parse(report)
  await recordModelTestStatus(ctx.deps.db, target.computerId, result.ok ? 'success' : 'failed')
  return result
}
const computerRuntimeInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, runtimeType: z.string().min(1) }), raw)
  const actor = await requireAuditActor(ctx)
  const target = await controlComputerTarget(ctx, p.id)
  const manifest = await readCloudManifest(ctx.deps.db.orm)
  const compat = manifest?.engines.find((engine) => engine.type === p.runtimeType)?.compat ?? null
  const result = await call(
    ctx,
    target,
    'runtime/install',
    { runtimeType: p.runtimeType, ...(compat === null ? {} : { compat }) },
    toolInstallResponse,
  )
  // B 类：Server→Daemon 代理无 Server 事务，成功审计独立写；写失败 fail-closed 报错、不降级。
  await recordAuditStandalone(sql(ctx), {
    action: 'computer/runtimeInstall',
    targetType: 'computer',
    targetId: p.id,
    targetName: target.name ?? null,
    actor,
    after: { runtimeType: p.runtimeType, installing: result.installing },
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return result
}
const computerDependencyInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ id: IdSchema, dependencyId: z.literal('git-for-windows') }), raw)
  const actor = await requireAuditActor(ctx)
  const target = await controlComputerTarget(ctx, p.id)
  const result = await call(
    ctx,
    target,
    'dependency/install',
    dependencyInstallParams.parse({ dependencyId: p.dependencyId }),
    dependencyInstallResponse,
  )
  await recordAuditStandalone(sql(ctx), {
    action: 'computer/dependencyInstall',
    targetType: 'computer',
    targetId: p.id,
    targetName: target.name ?? null,
    actor,
    after: { dependencyId: p.dependencyId, installing: result.installing },
    sourceIp: ctx.sourceIp ?? null,
    requestId: ctx.requestId,
  })
  return result
}
const sessionStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ sessionId: IdSchema }), raw)
  const result = await call(
    ctx,
    await sessionTarget(ctx, p.sessionId),
    'session/status',
    { sessionIds: [p.sessionId] },
    sessionStatusResponse,
  )
  if (result.sessions.length !== 1 || result.sessions[0]?.sessionId !== p.sessionId)
    throw new RpcError('InvalidDaemonResponse', '接入器返回了无效的对话状态')
  return result.sessions[0]
}
const sessionMessages: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      sessionId: IdSchema,
      afterSeq: z.number().int().nonnegative().optional(),
      beforeSeq: z.number().int().positive().optional(),
      limit: z.number().int().positive().max(1_000).default(50),
    }),
    raw,
  )
  return call(
    ctx,
    await sessionTarget(ctx, p.sessionId),
    'session/messages',
    p,
    z.object({
      events: z.array(z.unknown()),
      nextCursor: z.number().int().nonnegative(),
      hasMore: z.boolean(),
    }),
  )
}

function sessionRoute(action: string, schema: z.ZodType): RpcHandler {
  return async (ctx, raw) => {
    const p = parse(z.object({ sessionId: IdSchema }), raw)
    return call(
      ctx,
      await sessionTarget(ctx, p.sessionId),
      action,
      { sessionId: p.sessionId },
      schema,
    )
  }
}
export const agentModelOptions: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      runtimeType: z.string().min(1),
    }),
    raw,
  )
  const target = await controlComputerTarget(ctx, p.computerId)
  const computer = await assertComputer(sql(ctx), p.computerId)
  // 推荐是 runtime 逻辑，但需要 provider 的原始 URL；这里按 owner 一次取全，
  // 由 daemon 在同一循环里算 providerRecommendations。
  const rows = await sql(ctx)
    .select({
      id: modelProviders.id,
      anthropicUrl: modelProviders.anthropicUrl,
      openaiUrl: modelProviders.openaiUrl,
      geminiUrl: modelProviders.geminiUrl,
    })
    .from(modelProviders)
    .where(
      and(
        eq(modelProviders.ownerUserId, Number(computer.ownerUserId)),
        isNull(modelProviders.deletedAt),
      ),
    )
  const providers = rows.map((row) => ({
    id: Number(row.id),
    anthropicUrl: row.anthropicUrl,
    openaiUrl: row.openaiUrl,
    geminiUrl: row.geminiUrl,
  }))
  return call(
    ctx,
    target,
    'agent/modelOptions',
    { runtimeType: p.runtimeType, providers },
    agentModelOptionsResponse,
  )
}
const codeBuddyAuthStart: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      attemptId: z.string().uuid(),
      environment: z.enum(['internal', 'external']),
    }),
    raw,
  )
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'codebuddy/authStart',
    { attemptId: p.attemptId, environment: p.environment },
    codeBuddyAuthStartResponse,
    20_000,
  )
}
const codeBuddyAuthStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema, attemptId: z.string().uuid() }), raw)
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'codebuddy/authStatus',
    { attemptId: p.attemptId },
    codeBuddyAuthStatusResponse,
  )
}
const codeBuddyAuthCancel: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema, attemptId: z.string().uuid() }), raw)
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'codebuddy/authCancel',
    { attemptId: p.attemptId },
    codeBuddyAuthCancelResponse,
  )
}
const antigravityAuthStart: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      attemptId: z.string().uuid().optional(),
    }),
    raw,
  )
  const attemptId = p.attemptId ?? crypto.randomUUID()
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'antigravity/authStart',
    { attemptId },
    antigravityAuthStartResponse,
    25_000,
  )
}
const antigravityAuthSubmitCode: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      attemptId: z.string().uuid(),
      code: z.string().trim().min(1),
    }),
    raw,
  )
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'antigravity/authSubmitCode',
    { attemptId: p.attemptId, code: p.code },
    antigravityAuthSubmitCodeResponse,
    100_000,
  )
}
const antigravityAuthCancel: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema, attemptId: z.string().uuid() }), raw)
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'antigravity/authCancel',
    { attemptId: p.attemptId },
    antigravityAuthCancelResponse,
  )
}
const antigravityAuthLogout: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'antigravity/authLogout',
    {},
    antigravityAuthLogoutResponse,
    25_000,
  )
}
/** 退出登录要真的起一次 CLI 并等它清会话，和 authStart 同一档预算。 */
const codeBuddyAuthLogout: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'codebuddy/authLogout',
    {},
    codeBuddyAuthLogoutResponse,
    20_000,
  )
}
/**
 * 用量报告在 Daemon 内同步跑 7 个来源、每个来源 2 条 ccusage 子命令（单条上限 15s），
 * 本机 30 天实测 15–23s；Webapp 这条路给 70s。共享默认 30s 会在正常负载下误判超时。
 * 超过 60s 应改成异步任务，而不是继续抬高这个值。
 */
const USAGE_GENERATE_DAEMON_TIMEOUT_MS = 60_000

const usage: RpcHandler = async (ctx, raw) => {
  const p = parse(
    z.object({
      computerId: IdSchema,
      days: z.union([z.literal(7), z.literal(14), z.literal(30)]),
    }),
    raw,
  )
  const report = await call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'runtime/usage',
    { days: p.days },
    usageResponse,
    USAGE_GENERATE_DAEMON_TIMEOUT_MS,
  )
  if (report.taskUsage.length === 0) return report

  const taskIds = [...new Set(report.taskUsage.map((row) => row.taskId))]
  const agentIds = [...new Set(report.taskUsage.map((row) => row.agentId))]
  const [taskRows, agentRows] = await Promise.all([
    sql(ctx)
      .select({ id: tasks.id, title: tasks.title })
      .from(tasks)
      .where(and(inArray(tasks.id, taskIds), taskRepoNotDeleted(sql(ctx)))),
    sql(ctx)
      .select({ id: agents.id, name: agents.name })
      .from(agents)
      .where(and(inArray(agents.id, agentIds), isNull(agents.deletedAt))),
  ])
  const taskTitles = new Map(taskRows.map((row) => [row.id, row.title]))
  const agentNames = new Map(agentRows.map((row) => [row.id, row.name]))
  return {
    ...report,
    taskUsage: report.taskUsage.map((row) => ({
      ...row,
      taskTitle: taskTitles.get(row.taskId) ?? row.taskTitle,
      agentName: agentNames.get(row.agentId) ?? row.agentName,
    })),
  }
}
const ccusageStatus: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'usage/ccusageStatus',
    {},
    ccusageStatusResponse,
  )
}
const ccusageInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ computerId: IdSchema }), raw)
  return call(
    ctx,
    await controlComputerTarget(ctx, p.computerId),
    'usage/ccusageInstall',
    {},
    toolInstallResponse,
  )
}
/** 按 providerId 取库存 apiKey（owner/超管），密钥不出服务端。 */
async function storedProviderApiKey(
  ctx: Parameters<RpcHandler>[0],
  providerId: number,
): Promise<string> {
  const actor = await requireResourceActor(ctx)
  const db = sql(ctx)
  const [provider] = await db
    .select()
    .from(modelProviders)
    .where(and(eq(modelProviders.id, providerId), isNull(modelProviders.deletedAt)))
    .limit(1)
  if (!provider) throw new RpcError('ObjectNotFound', '模型不存在')
  if (!actor.isSuperAdmin && Number(provider.ownerUserId) !== actor.userId)
    throw new RpcError('PermissionDenied', '你没有访问该模型的权限')
  return ctx.deps.secretBox.open(SECRET_AAD.modelProvidersApiKey, provider.apiKey)
}

const providerSelfTest: RpcHandler = async (ctx, raw) => {
  const common = {
    anthropicUrl: NullableHttpUrlSchema,
    openaiUrl: NullableHttpUrlSchema,
    geminiUrl: NullableHttpUrlSchema.optional(),
    isSupportResponsesApi: z.boolean(),
    modelId: z.string().trim().min(1),
  }
  const p = parse(
    z
      .object({
        computerId: IdSchema,
        apiKey: z.string().trim().min(1).optional(),
        providerId: IdSchema.optional(),
        ...common,
      })
      .superRefine((value, issue) => {
        if ((value.apiKey === undefined) === (value.providerId === undefined))
          issue.addIssue({ code: 'custom', message: 'apiKey 与 providerId 必须恰好一个' })
        if (!value.anthropicUrl && !value.openaiUrl && !value.geminiUrl)
          issue.addIssue({
            code: 'custom',
            path: ['anthropicUrl'],
            message: '至少填写一个 URL',
          })
        if (value.isSupportResponsesApi && !value.openaiUrl)
          issue.addIssue({
            code: 'custom',
            path: ['isSupportResponsesApi'],
            message: '启用 Responses API 时必须填写 OpenAI URL',
          })
      }),
    raw,
  )
  // 自检在用户选定的电脑上执行（Server 不出站）：先判电脑归属，再解析库存密钥。
  const target = await controlComputerTarget(ctx, p.computerId)
  const apiKey = p.apiKey !== undefined ? p.apiKey : await storedProviderApiKey(ctx, p.providerId!)
  const result = providerSelfTestResponse.parse(
    await call(
      ctx,
      target,
      'runtime/providerSelfTest',
      {
        apiKey,
        anthropicUrl: p.anthropicUrl,
        openaiUrl: p.openaiUrl,
        ...(p.geminiUrl !== undefined ? { geminiUrl: p.geminiUrl } : {}),
        isSupportResponsesApi: p.isSupportResponsesApi,
        modelId: p.modelId,
      },
      providerSelfTestResponse,
    ),
  )
  // 任一模型成功就算这次检测成功；全失败才是 failed。
  await recordModelTestStatus(
    ctx.deps.db,
    target.computerId,
    result.results.some((item) => item.status === 'success') ? 'success' : 'failed',
  )
  return result
}
const agentSelfTest: RpcHandler = async (ctx, raw) => {
  const p = parse(z.object({ agentId: IdSchema }), raw)
  // 先判归属（软删=删除 -> 404；非 owner/超管 -> 403），再触达设备
  await assertAgentControl(sql(ctx), await requireResourceActor(ctx), p.agentId)
  return agentSelfTestResponse.parse(await runAgentSelfTest(ctx, p.agentId))
}
const performanceQuery = z.object({
  computerId: IdSchema,
  since: z.number().int().nonnegative(),
  until: z.number().int().positive(),
  sessionId: IdSchema.optional(),
  taskId: IdSchema.optional(),
  providerId: IdSchema.optional(),
  runtimeType: z.string().min(1).max(100).optional(),
  modelKey: z.string().min(1).max(300).optional(),
  proxyMode: z.enum(['direct', 'http', 'https', 'socks', 'unknown']).optional(),
  bucket: z.enum(['hour', 'day']).optional(),
})

const performanceListQuery = performanceQuery.extend({
  limit: z.number().int().positive().max(500).optional(),
  offset: z.number().int().nonnegative().optional(),
  order: z.enum(['recent', 'impact']).optional(),
  modelOnly: z.boolean().optional(),
  problemOnly: z.boolean().optional(),
})

const modelPerformanceSummary: RpcHandler = async (ctx, raw) => {
  const p = parse(performanceQuery, raw)
  const { computerId, ...params } = p
  return call(
    ctx,
    await controlComputerTarget(ctx, computerId),
    'runtime/modelPerformanceSummary',
    params,
    performanceSummaryResponse,
  )
}
const modelPerformanceList: RpcHandler = async (ctx, raw) => {
  const p = parse(performanceListQuery, raw)
  const { computerId, ...params } = p
  return call(
    ctx,
    await controlComputerTarget(ctx, computerId),
    'runtime/modelPerformanceList',
    params,
    performanceListResponse,
  )
}
export function registerTransientRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/status': computerStatus,
    'computer/skillList': computerSkillList,
    'computer/skillRead': computerSkillRead,
    'computer/resource': computerResource,
    'computer/runtimeInfo': computerRuntimeInfo,
    'computer/runtimeCredential': computerRuntimeCredential,
    'computer/runtimeProbe': computerRuntimeProbe,
    'computer/runtimeInstall': computerRuntimeInstall,
    'computer/dependencyInstall': computerDependencyInstall,
    'session/status': sessionStatus,
    'session/messages': sessionMessages,
    'session/interrupt': sessionRoute('session/interrupt', interruptResponse),
    'session/gitStatus': sessionRoute('session/gitStatus', gitStatusResponse),
    'session/contextUsage': sessionRoute('session/contextUsage', contextUsageResponse),
    'session/runtimeInfo': sessionRoute('session/runtimeInfo', sessionRuntimeInfoResponse),
    'agent/modelOptions': agentModelOptions,
    'antigravity/authStart': antigravityAuthStart,
    'antigravity/authSubmitCode': antigravityAuthSubmitCode,
    'antigravity/authCancel': antigravityAuthCancel,
    'antigravity/authLogout': antigravityAuthLogout,
    'codebuddy/authStart': codeBuddyAuthStart,
    'codebuddy/authStatus': codeBuddyAuthStatus,
    'codebuddy/authCancel': codeBuddyAuthCancel,
    'codebuddy/authLogout': codeBuddyAuthLogout,
    'usage/generate': usage,
    'usage/ccusageStatus': ccusageStatus,
    'usage/ccusageInstall': ccusageInstall,
    'modelPerformance/summary': modelPerformanceSummary,
    'modelPerformance/list': modelPerformanceList,
    'modelProvider/selfTest': providerSelfTest,
    'agent/selfTest': agentSelfTest,
  }))
    register(method, handler)
}
