import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos, teamMembers, teams, users } from './db/schema.js'
import type { GiteaOrgConfigRead } from './gitea-config.js'
import { normalizeGiteaBaseUrl, readGiteaOrgConfig, validateGiteaBaseUrl } from './gitea-config.js'
import { type GiteaOrgProbe, giteaOrgErrorFor, mapGiteaOrgProbe } from './gitea-org.js'
import * as gitea from './gitea-repo.js'
import { detachOtherMappedTeams, markRepoMissing } from './gitea-sync.js'
import { teamMemberUserIds } from './repo-visibility.js'
import type { SecretBox } from './secret-box.js'
import { giteaTeamName } from './slug-name.js'

/**
 * 团队 ↔ Gitea 团队成员 / 仓库访问的收敛器（设计 v8 §七）。
 *
 * 队列：同一 teamId 进程内串行，自动触发、团队页按钮、syncSelf 共用一条队列；
 * 不同团队并行。syncSelf 在 PUT 前重新确认 DB 成员，避免移出后被 WebView 关闭兜底加回。
 *
 * deadline：
 * - 后台触发在队列任务体里算 deadline（排队不计入）；
 * - 团队页按钮 / syncSelf 在调用开始时算，排队等待计入；
 * - 过期后不再发起 Gitea 写。
 */

export const GITEA_TEAM_SYNC_BUDGET_MS = 20_000
export const GITEA_TEAM_ACCESS_BUDGET_MS = 5_000
const FIND_MISSING_CONCURRENCY = 4

export type GiteaPendingLogin = { userId: number; name: string }
export type TeamSyncError = { code: gitea.GiteaRepoErrorCode; message: string }

export type SyncTeamResult = {
  skipped: 'team-deleted' | 'no-builtin-repos' | 'no-team' | null
  teamCreated: boolean
  membersAdded: number
  membersRemoved: number
  reposAttached: number
  staleReposRemoved: number
  pendingLogins: GiteaPendingLogin[]
  error: TeamSyncError | null
}

export type SyncSelfResult = {
  teams: number
  joined: number
  pending: boolean
  error: TeamSyncError | null
}

export type TeamGiteaAccessState =
  | 'no-builtin-repos'
  | 'not-configured'
  | 'not-enabled'
  | 'enabled'
  | 'unavailable'

export type TeamGiteaAccess = {
  state: TeamGiteaAccessState
  enabledCount: number
  pendingLogins: GiteaPendingLogin[]
  unsyncedCount: number
  syncError: string | null
  message: string | null
}

type SyncTeamOptions = {
  deadline: number
  createTeam: boolean
  fetchImpl?: typeof fetch
}

type SyncSelfOptions = {
  deadline: number
  retryDelaysMs?: readonly number[]
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
}

type TeamRow = typeof teams.$inferSelect
type DesiredMembers = { ids: number[]; names: Map<number, string> }

const queues = new Map<number, Promise<unknown>>()

/** 同一 teamId 串行；不同团队并行。任务失败不阻断后续任务。 */
export function enqueueTeamSync<T>(teamId: number, task: () => Promise<T>): Promise<T> {
  const previous = queues.get(teamId) ?? Promise.resolve()
  const next = previous.catch(() => undefined).then(task)
  queues.set(teamId, next)
  void next
    .finally(() => {
      if (queues.get(teamId) === next) queues.delete(teamId)
    })
    // 只为让 void 掉的链不产生 unhandledRejection：next 的拒绝已返回给调用方，finally 里只操作 Map。
    .catch(() => undefined)
  return next
}

/** 测试 / 优雅退出用：等所有团队的队列真正跑完。 */
export async function awaitTeamSyncs(): Promise<void> {
  while (queues.size > 0) await Promise.allSettled([...queues.values()])
}

export function logTeamSyncError(error: unknown): void {
  console.error('[gitea] 团队后台同步异常', error)
}

function logSyncSelf(result: SyncSelfResult, userId: number): void {
  console.info('[gitea] syncSelf', {
    userId,
    teams: result.teams,
    joined: result.joined,
    pending: result.pending,
    errorCode: result.error?.code ?? null,
  })
}

function emptyResult(): SyncTeamResult {
  return {
    skipped: null,
    teamCreated: false,
    membersAdded: 0,
    membersRemoved: 0,
    reposAttached: 0,
    staleReposRemoved: 0,
    pendingLogins: [],
    error: null,
  }
}

function syncTimeout(): gitea.GiteaRepoError {
  return new gitea.GiteaRepoError('gitea_unreachable', '同步 Gitea 访问超时（20s），请稍后重试。')
}

function accessTimeout(): gitea.GiteaRepoError {
  return new gitea.GiteaRepoError(
    'gitea_unreachable',
    '读取 Gitea 访问状态超时（5s），请稍后重试。',
  )
}

const GLOBAL_ERROR_CODES = new Set<gitea.GiteaRepoErrorCode>([
  'gitea_unreachable',
  'gitea_service_token_invalid',
  'gitea_org_no_permission',
  'gitea_not_configured',
  'gitea_config_incomplete',
])

function isGlobalGiteaError(code: gitea.GiteaRepoErrorCode): boolean {
  return GLOBAL_ERROR_CODES.has(code)
}

function teamSyncMessage(error: gitea.GiteaRepoError): string {
  if (error.code === 'gitea_name_conflict')
    return 'Gitea 中已存在同名团队，系统不会覆盖。请先在 Gitea 中处理后再重试。'
  return error.message
}

function recordFailure(failures: gitea.GiteaRepoError[], error: unknown): void {
  const repoError = gitea.toGiteaRepoError(error)
  if (isGlobalGiteaError(repoError.code)) throw repoError
  failures.push(repoError)
}

function ensureBudget(ctx: gitea.GiteaCallContext): void {
  if (gitea.remainingMs(ctx.deadline) <= 0) throw syncTimeout()
}

function configError(config: GiteaOrgConfigRead, probe: GiteaOrgProbe): gitea.GiteaRepoError {
  return gitea.toGiteaRepoError(giteaOrgErrorFor(mapGiteaOrgProbe(config, probe)))
}

async function loadConfig(orm: ServerOrm, box: SecretBox): Promise<GiteaOrgConfigRead> {
  const config = await readGiteaOrgConfig(orm, box)
  if (config.missing.length > 0) throw configError(config, { kind: 'config-missing' })
  const issue = validateGiteaBaseUrl(config.giteaUrl)
  if (issue) throw configError(config, { kind: 'invalid-url', message: issue })
  return config
}

function makeContext(
  config: GiteaOrgConfigRead,
  deadline: number,
  fetchImpl?: typeof fetch,
): gitea.GiteaCallContext {
  return {
    baseUrl: normalizeGiteaBaseUrl(config.giteaUrl),
    token: config.serviceToken,
    org: config.orgName,
    deadline,
    fetchImpl: fetchImpl ?? fetch,
  }
}

async function loadTeam(orm: ServerOrm, teamId: number): Promise<TeamRow | null> {
  const [team] = await orm.select().from(teams).where(eq(teams.id, teamId)).limit(1)
  return team ?? null
}

async function loadLiveBuiltinRepos(orm: ServerOrm, teamId: number) {
  return await orm
    .select({
      id: repos.id,
      name: repos.name,
      giteaRepoName: repos.giteaRepoName,
      gitUrl: repos.gitUrl,
    })
    .from(repos)
    .where(
      and(eq(repos.teamId, teamId), eq(repos.repoType, 'builtin_gitea'), isNull(repos.deletedAt)),
    )
}

/** 删除收敛要动的仓库包含已软删库（软删不动 Gitea，团队访问可能还在）。 */
async function loadAllBuiltinRepos(orm: ServerOrm, teamId: number) {
  return await orm
    .select({
      id: repos.id,
      giteaRepoId: repos.giteaRepoId,
      giteaRepoName: repos.giteaRepoName,
    })
    .from(repos)
    .where(
      and(
        eq(repos.teamId, teamId),
        eq(repos.repoType, 'builtin_gitea'),
        isNotNull(repos.giteaRepoId),
      ),
    )
}

/** 删除收敛成功：映射与 error 一起清，保证「已删团队仍保留映射」= 没收敛完。 */
async function clearTeamMapping(orm: ServerOrm, teamId: number): Promise<void> {
  await orm
    .update(teams)
    .set({
      giteaTeamId: null,
      giteaTeamName: null,
      giteaSyncError: null,
      updatedAt: Date.now(),
    })
    .where(eq(teams.id, teamId))
}

async function loadDesiredMembers(orm: ServerOrm, teamId: number): Promise<DesiredMembers> {
  const ids = [...(await teamMemberUserIds(orm, teamId))]
  const names = new Map<number, string>()
  if (ids.length > 0) {
    const rows = await orm
      .select({ id: users.id, displayName: users.displayName, account: users.account })
      .from(users)
      .where(inArray(users.id, ids))
    for (const row of rows) {
      names.set(Number(row.id), row.displayName.trim() || row.account)
    }
  }
  for (const id of ids) if (!names.has(id)) names.set(id, `用户 ${String(id)}`)
  return { ids, names }
}

function pendingOf(userId: number, desired: DesiredMembers): GiteaPendingLogin {
  return { userId, name: desired.names.get(userId) ?? `用户 ${String(userId)}` }
}

function parseStableLoginName(value: string | null): number | null {
  if (value === null || !/^[1-9][0-9]*$/.test(value)) return null
  const id = Number(value)
  return Number.isSafeInteger(id) ? id : null
}

async function writeTeamSyncError(
  orm: ServerOrm,
  teamId: number,
  message: string | null,
): Promise<void> {
  try {
    await orm
      .update(teams)
      .set({ giteaSyncError: message, updatedAt: Date.now() })
      .where(eq(teams.id, teamId))
  } catch (error) {
    console.error('[gitea] 写团队同步错误失败', { teamId, error })
  }
}

async function createTeamForSync(
  orm: ServerOrm,
  ctx: gitea.GiteaCallContext,
  config: GiteaOrgConfigRead,
  team: TeamRow,
): Promise<gitea.GiteaTeam> {
  await gitea.ensureRepoOrg(ctx, config)
  const created = await gitea.createTeam(ctx, giteaTeamName(team.name, Number(team.id)))
  await orm
    .update(teams)
    .set({
      giteaTeamId: created.id,
      giteaTeamName: created.name,
      updatedAt: Date.now(),
    })
    .where(eq(teams.id, Number(team.id)))
  return created
}

async function syncTeamMembers(
  ctx: gitea.GiteaCallContext,
  giteaTeamId: number,
  desired: DesiredMembers,
  result: SyncTeamResult,
  failures: gitea.GiteaRepoError[],
): Promise<void> {
  const current = await gitea.listTeamMembers(ctx, giteaTeamId)
  const currentById = new Map<number, string>()
  for (const member of current) {
    if (member.sourceId === 0) continue
    const userId = parseStableLoginName(member.loginName)
    if (userId === null) continue
    currentById.set(userId, member.login)
  }

  const desiredIds = new Set(desired.ids)
  // 先加后删：新负责人 / 新成员先拿到访问，旧成员在同一轮同步末尾撤销。
  for (const userId of desired.ids) {
    if (currentById.has(userId)) continue
    try {
      ensureBudget(ctx)
      const username = await gitea.resolveGiteaUsername(ctx, userId)
      if (username === null) {
        result.pendingLogins.push(pendingOf(userId, desired))
        continue
      }
      await gitea.addTeamMember(ctx, giteaTeamId, username)
      result.membersAdded += 1
    } catch (error) {
      recordFailure(failures, error)
    }
  }

  for (const [userId, login] of currentById) {
    if (desiredIds.has(userId)) continue
    try {
      ensureBudget(ctx)
      await gitea.removeTeamMember(ctx, giteaTeamId, login)
      result.membersRemoved += 1
    } catch (error) {
      recordFailure(failures, error)
    }
  }
}

async function syncTeamRepos(
  orm: ServerOrm,
  ctx: gitea.GiteaCallContext,
  giteaTeamId: number,
  repoRows: Awaited<ReturnType<typeof loadLiveBuiltinRepos>>,
  result: SyncTeamResult,
  failures: gitea.GiteaRepoError[],
): Promise<void> {
  for (const repo of repoRows) {
    if (!repo.gitUrl || !repo.giteaRepoName) continue
    try {
      ensureBudget(ctx)
      await gitea.attachRepoToTeam(ctx, giteaTeamId, repo.giteaRepoName)
      result.reposAttached += 1
      result.staleReposRemoved += await detachOtherMappedTeams(
        orm,
        ctx,
        repo.giteaRepoName,
        giteaTeamId,
      )
    } catch (error) {
      const repoError = gitea.toGiteaRepoError(error)
      if (repoError.code === 'gitea_repo_missing') {
        await markRepoMissing(orm, Number(repo.id), repoError.message)
        continue
      }
      recordFailure(failures, error)
    }
  }
}

/**
 * 已删团队的收敛：只撤销，不写回成员 / 权限。
 *
 * 顺序：定位团队 -> 撤仓库访问（按 id 解析当前名）-> 清空 Gitea 当前成员 ->
 * 撤干净后才改名墓碑 -> 清映射。任何撤销失败都保留映射与 error，且不改墓碑名；
 * 重试从步骤 1 重新走，全部操作幂等。团队对象保留，不 DELETE。
 */
async function convergeDeletedTeam(
  orm: ServerOrm,
  box: SecretBox,
  team: TeamRow,
  options: SyncTeamOptions,
  result: SyncTeamResult,
): Promise<SyncTeamResult> {
  result.skipped = 'team-deleted'
  const teamId = Number(team.id)
  // 绝大多数团队从未开通过内置库：没有映射就没有可撤销的 Gitea 对象。
  // 这里必须 no-op，不能读配置 / 发请求，否则未配置 Gitea 的部署会报假失败。
  if (team.giteaTeamId === null) {
    await writeTeamSyncError(orm, teamId, null)
    return result
  }

  const config = await loadConfig(orm, box)
  const ctx = makeContext(config, options.deadline, options.fetchImpl)
  const giteaTeamId = Number(team.giteaTeamId)
  const current = await gitea.getTeam(ctx, giteaTeamId)
  if (!current) {
    // 团队已被外部删除：访问不可能还存在，清映射即完成。
    await clearTeamMapping(orm, teamId)
    return result
  }

  const failures: gitea.GiteaRepoError[] = []
  const repoRows = await loadAllBuiltinRepos(orm, teamId)
  for (const repo of repoRows) {
    try {
      ensureBudget(ctx)
      const repoNow = await gitea.getRepoById(ctx, Number(repo.giteaRepoId))
      // 仓库已删除 / 已转移出配置组织：当前团队不可能再持有它的访问。
      if (!repoNow || repoNow.ownerLogin !== ctx.org) continue
      await gitea.detachRepoFromTeam(ctx, giteaTeamId, repoNow.name)
      result.staleReposRemoved += 1
    } catch (error) {
      recordFailure(failures, error)
    }
  }

  let members: gitea.GiteaTeamMember[]
  try {
    ensureBudget(ctx)
    members = await gitea.listTeamMembers(ctx, giteaTeamId)
  } catch (error) {
    // 团队在定位后被手工删除：确认一下，确认不存在就清映射完成，不报永久失败。
    if ((await gitea.getTeam(ctx, giteaTeamId)) === null) {
      await clearTeamMapping(orm, teamId)
      return result
    }
    throw error
  }
  for (const member of members) {
    try {
      ensureBudget(ctx)
      await gitea.removeTeamMember(ctx, giteaTeamId, member.login)
      result.membersRemoved += 1
    } catch (error) {
      recordFailure(failures, error)
    }
  }

  if (failures.length > 0) {
    const first = failures[0] as gitea.GiteaRepoError
    const message = teamSyncMessage(first)
    await writeTeamSyncError(orm, teamId, message)
    result.error = { code: first.code, message }
    return result
  }

  // 撤销全部成功后才立墓碑；同名不 PATCH（重试幂等）。
  const tombstone = `deleted-${String(teamId)}`
  if (current.name !== tombstone) await gitea.renameTeam(ctx, giteaTeamId, tombstone)

  await clearTeamMapping(orm, teamId)
  return result
}

export async function syncTeam(
  orm: ServerOrm,
  box: SecretBox,
  teamId: number,
  options: SyncTeamOptions,
): Promise<SyncTeamResult> {
  const result = emptyResult()
  try {
    const team = await loadTeam(orm, teamId)
    if (!team) {
      result.skipped = 'no-team'
      return result
    }
    if (team.deletedAt !== null) return await convergeDeletedTeam(orm, box, team, options, result)

    const repoRows = await loadLiveBuiltinRepos(orm, teamId)
    // 没有映射且没有 live 库：没有可同步的 Gitea 对象；不读配置、不建空团队。
    if (team.giteaTeamId === null && repoRows.length === 0) {
      await writeTeamSyncError(orm, teamId, null)
      result.skipped = 'no-builtin-repos'
      return result
    }
    // 自动触发（createTeam=false）在未映射团队上必须 no-op：不读配置、不建团队。
    if (team.giteaTeamId === null && !options.createTeam) {
      result.skipped = 'no-team'
      return result
    }
    if (gitea.remainingMs(options.deadline) <= 0) throw syncTimeout()

    const config = await loadConfig(orm, box)
    const ctx = makeContext(config, options.deadline, options.fetchImpl)

    let giteaTeamId: number
    if (team.giteaTeamId !== null) {
      const current = await gitea.getTeam(ctx, Number(team.giteaTeamId))
      if (!current) {
        // 已映射但 Gitea 团队丢失：没有 live 库就没有可挂载对象，清映射即可；
        // 有 live 库才重建（团队是投影）。
        if (repoRows.length === 0) {
          await clearTeamMapping(orm, teamId)
          result.skipped = 'no-builtin-repos'
          return result
        }
        const created = await createTeamForSync(orm, ctx, config, team)
        giteaTeamId = created.id
        result.teamCreated = true
      } else {
        const targetName = giteaTeamName(team.name, Number(team.id))
        let next = current
        if (next.name !== targetName) {
          next = await gitea.renameTeam(ctx, Number(team.giteaTeamId), targetName)
          // PATCH 成功立即落库；之后 units 失败也不影响「Gitea 已是新名」这个事实。
          await orm
            .update(teams)
            .set({ giteaTeamName: next.name, updatedAt: Date.now() })
            .where(eq(teams.id, teamId))
        } else if (team.giteaTeamName !== next.name) {
          // PATCH 过但落库失败 / 外部改名后回写：当前 Gitea 名就是目标名。
          await orm
            .update(teams)
            .set({ giteaTeamName: next.name, updatedAt: Date.now() })
            .where(eq(teams.id, teamId))
        }
        next = await gitea.ensureTeamAccess(ctx, next)
        giteaTeamId = next.id
      }
    } else {
      const created = await createTeamForSync(orm, ctx, config, team)
      giteaTeamId = created.id
      result.teamCreated = true
    }

    // 有映射但名下没有 live 库：改名 / units 已收敛，清 error 后返回。
    if (repoRows.length === 0) {
      await writeTeamSyncError(orm, teamId, null)
      result.skipped = 'no-builtin-repos'
      return result
    }

    const desired = await loadDesiredMembers(orm, teamId)
    const failures: gitea.GiteaRepoError[] = []
    await syncTeamMembers(ctx, giteaTeamId, desired, result, failures)
    await syncTeamRepos(orm, ctx, giteaTeamId, repoRows, result, failures)

    if (failures.length > 0) {
      const first = failures[0] as gitea.GiteaRepoError
      const message = teamSyncMessage(first)
      await writeTeamSyncError(orm, teamId, message)
      result.error = { code: first.code, message }
    } else {
      await writeTeamSyncError(orm, teamId, null)
    }
    return result
  } catch (error) {
    const repoError = gitea.toGiteaRepoError(error)
    const message = teamSyncMessage(repoError)
    await writeTeamSyncError(orm, teamId, message)
    result.error = { code: repoError.code, message }
    console.warn('[gitea] 团队同步失败', {
      teamId,
      code: repoError.code,
      detail: repoError.detail,
    })
    return result
  }
}

/** 团队页失败时的「重试」与超管重试：预算从 RPC 开始算，排队等待计入。 */
export function syncTeamAccessNow(
  orm: ServerOrm,
  box: SecretBox,
  teamId: number,
): Promise<SyncTeamResult> {
  const deadline = Date.now() + GITEA_TEAM_SYNC_BUDGET_MS
  return enqueueTeamSync(teamId, () => syncTeam(orm, box, teamId, { deadline, createTeam: true }))
}

/** 成员增删 / 负责人变化后的后台同步：deadline 在任务体真正开始时才算。 */
export function scheduleTeamSync(
  orm: ServerOrm,
  box: SecretBox,
  teamId: number,
): Promise<SyncTeamResult> {
  return enqueueTeamSync(teamId, () =>
    syncTeam(orm, box, teamId, {
      deadline: Date.now() + GITEA_TEAM_SYNC_BUDGET_MS,
      createTeam: false,
    }),
  )
}

async function loadUserTeamIds(orm: ServerOrm, userId: number): Promise<number[]> {
  const owned = await orm
    .select({ id: teams.id })
    .from(teams)
    .where(
      and(eq(teams.ownerUserId, userId), isNull(teams.deletedAt), isNotNull(teams.giteaTeamId)),
    )
  const member = await orm
    .select({ id: teams.id })
    .from(teamMembers)
    .innerJoin(teams, eq(teams.id, teamMembers.teamId))
    .where(
      and(eq(teamMembers.userId, userId), isNull(teams.deletedAt), isNotNull(teams.giteaTeamId)),
    )
  return [...new Set([...owned, ...member].map((row) => Number(row.id)))]
}

async function isStillTeamHuman(orm: ServerOrm, team: TeamRow, userId: number): Promise<boolean> {
  if (Number(team.ownerUserId) === userId) return true
  const [member] = await orm
    .select({ id: teamMembers.id })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, Number(team.id)), eq(teamMembers.userId, userId)))
    .limit(1)
  return member !== undefined
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function resolveUsernameWithRetries(
  ctx: gitea.GiteaCallContext,
  userId: number,
  delays: readonly number[],
  sleep: (ms: number) => Promise<void>,
): Promise<string | null> {
  for (const delay of delays) {
    if (delay > 0) {
      const remaining = gitea.remainingMs(ctx.deadline)
      if (remaining <= 0) throw syncTimeout()
      // 不要把 1s / 3s 的重试睡眠睡过 20s 预算。
      await sleep(Math.min(delay, remaining))
    }
    if (gitea.remainingMs(ctx.deadline) <= 0) throw syncTimeout()
    const username = await gitea.resolveGiteaUsername(ctx, userId)
    if (username !== null) return username
  }
  return null
}

export async function syncSelf(
  orm: ServerOrm,
  box: SecretBox,
  userId: number,
  options: SyncSelfOptions,
): Promise<SyncSelfResult> {
  const result: SyncSelfResult = { teams: 0, joined: 0, pending: false, error: null }
  try {
    const teamIds = await loadUserTeamIds(orm, userId)
    result.teams = teamIds.length
    if (teamIds.length === 0) return result
    if (gitea.remainingMs(options.deadline) <= 0) throw syncTimeout()

    const config = await loadConfig(orm, box)
    const ctx = makeContext(config, options.deadline, options.fetchImpl)
    const username = await resolveUsernameWithRetries(
      ctx,
      userId,
      options.retryDelaysMs ?? [0, 1000, 3000],
      options.sleep ?? defaultSleep,
    )
    if (username === null) {
      result.pending = true
      return result
    }

    for (const teamId of teamIds) {
      try {
        const joined = await enqueueTeamSync(teamId, async () => {
          if (gitea.remainingMs(options.deadline) <= 0) throw syncTimeout()
          const team = await loadTeam(orm, teamId)
          if (!team || team.deletedAt !== null || team.giteaTeamId === null) return 0
          if (!(await isStillTeamHuman(orm, team, userId))) return 0
          const current = await gitea.getTeam(ctx, Number(team.giteaTeamId))
          if (!current) return 0 // 404 不重建
          await gitea.addTeamMember(ctx, Number(team.giteaTeamId), username)
          return 1
        })
        result.joined += joined
      } catch (error) {
        const repoError = gitea.toGiteaRepoError(error)
        result.error ??= { code: repoError.code, message: repoError.message }
        if (isGlobalGiteaError(repoError.code)) break
      }
    }
    return result
  } catch (error) {
    const repoError = gitea.toGiteaRepoError(error)
    result.error = { code: repoError.code, message: repoError.message }
    return result
  } finally {
    logSyncSelf(result, userId)
  }
}

/** OIDC userinfo 成功后异步触发；不阻塞 userinfo 响应。 */
export function scheduleSyncSelfAfterLogin(orm: ServerOrm, box: SecretBox, userId: number): void {
  setImmediate(() => {
    const deadline = Date.now() + GITEA_TEAM_SYNC_BUDGET_MS
    void syncSelf(orm, box, userId, { deadline }).catch((error) => {
      console.error('[gitea] 登录后同步异常', { userId, error })
    })
  })
}

async function listMissingWithConcurrency(
  ctx: gitea.GiteaCallContext,
  missing: readonly number[],
  pending: number[],
  unsynced: number[],
): Promise<void> {
  let index = 0
  let stopped = false
  const workers = Array.from(
    { length: Math.min(FIND_MISSING_CONCURRENCY, missing.length) },
    async () => {
      for (;;) {
        const current = index
        index += 1
        if (current >= missing.length) return
        if (stopped) return
        const userId = missing[current] as number
        try {
          if (gitea.remainingMs(ctx.deadline) <= 0) throw accessTimeout()
          const username = await gitea.resolveGiteaUsername(ctx, userId)
          if (username === null) pending.push(userId)
          else unsynced.push(userId)
        } catch (error) {
          stopped = true
          throw error
        }
      }
    },
  )
  await Promise.all(workers)
}

export async function readTeamGiteaAccess(
  orm: ServerOrm,
  box: SecretBox,
  teamId: number,
  options: { deadline: number; fetchImpl?: typeof fetch },
): Promise<TeamGiteaAccess> {
  const team = await loadTeam(orm, teamId)
  const syncError = team?.giteaSyncError ?? null
  if (!team || team.deletedAt !== null) {
    return {
      state: 'not-enabled',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError,
      message: '团队不存在',
    }
  }
  const repoRows = await loadLiveBuiltinRepos(orm, teamId)
  if (repoRows.length === 0) {
    return {
      state: 'no-builtin-repos',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError,
      message: null,
    }
  }
  if (gitea.remainingMs(options.deadline) <= 0) {
    return {
      state: 'unavailable',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError,
      message: accessTimeout().message,
    }
  }

  try {
    // 先校验配置：有内置库、未建 Gitea 团队、配置缺失时也要返回 not-configured，
    // 不能落到 not-enabled 让负责人点一个永远失败的按钮。
    const config = await loadConfig(orm, box)
    if (team.giteaTeamId === null) {
      return {
        state: 'not-enabled',
        enabledCount: 0,
        pendingLogins: [],
        unsyncedCount: 0,
        syncError,
        message: 'Gitea 访问尚未开通。',
      }
    }
    const ctx = makeContext(config, options.deadline, options.fetchImpl)
    const currentTeam = await gitea.getTeam(ctx, Number(team.giteaTeamId))
    if (!currentTeam) {
      return {
        state: 'not-enabled',
        enabledCount: 0,
        pendingLogins: [],
        unsyncedCount: 0,
        syncError,
        message: 'Gitea 团队不存在，重试会重新创建。',
      }
    }
    const desired = await loadDesiredMembers(orm, teamId)
    const current = await gitea.listTeamMembers(ctx, Number(team.giteaTeamId))
    const currentById = new Map<number, string>()
    for (const member of current) {
      if (member.sourceId === 0) continue
      const userId = parseStableLoginName(member.loginName)
      if (userId === null) continue
      currentById.set(userId, member.login)
    }
    const enabledCount = desired.ids.filter((id) => currentById.has(id)).length
    const missing = desired.ids.filter((id) => !currentById.has(id))
    const pending: number[] = []
    const unsynced: number[] = []
    await listMissingWithConcurrency(ctx, missing, pending, unsynced)
    return {
      state: 'enabled',
      enabledCount,
      pendingLogins: pending.map((id) => pendingOf(id, desired)),
      unsyncedCount: unsynced.length,
      syncError,
      message: null,
    }
  } catch (error) {
    const repoError = gitea.toGiteaRepoError(error)
    if (repoError.code === 'gitea_not_configured' || repoError.code === 'gitea_config_incomplete') {
      return {
        state: 'not-configured',
        enabledCount: 0,
        pendingLogins: [],
        unsyncedCount: 0,
        syncError,
        message: '内置 Gitea 还没有配置完成，请联系管理员。',
      }
    }
    const baseMessage =
      gitea.remainingMs(options.deadline) <= 0 ? accessTimeout().message : repoError.message
    return {
      state: 'unavailable',
      enabledCount: 0,
      pendingLogins: [],
      unsyncedCount: 0,
      syncError,
      message: baseMessage.endsWith('。')
        ? `${baseMessage}其他内容不受影响。`
        : `${baseMessage}。其他内容不受影响。`,
    }
  }
}
