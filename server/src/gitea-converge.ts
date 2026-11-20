import { eq } from 'drizzle-orm'
import { computerSafeColumns } from './computer-columns.js'
import type { ServerOrm } from './db/database.js'
import { computers, repos, users } from './db/schema.js'
import { normalizeGiteaBaseUrl, readGiteaOrgConfig, validateGiteaBaseUrl } from './gitea-config.js'
import {
  deleteGiteaToken,
  findGiteaUser,
  GiteaDeviceError,
  giteaDeviceTokenName,
  listGiteaTokens,
  updateGiteaUser,
} from './gitea-device.js'
import { giteaOrgErrorFor, mapGiteaOrgProbe } from './gitea-org.js'
import { stopPushMirrorsForRepo } from './gitea-push-mirror.js'
import * as gitea from './gitea-repo.js'
import { syncRepo } from './gitea-sync.js'
import { enqueueTeamSync, GITEA_TEAM_SYNC_BUDGET_MS, syncTeam } from './gitea-team-sync.js'
import type { SecretBox } from './secret-box.js'

export class GiteaConvergeError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'GiteaConvergeError'
  }
}

const LAST_ADMIN_MESSAGE =
  'Gitea 管理员权限暂时取消不了：Gitea 至少要保留一名管理员。请先在 Gitea 指定另一名管理员，之后系统会自动补上。'
const EMPTY_LOGIN_NAME_MESSAGE = '该账号的 Gitea 登录名为空，无法安全更新；请在 Gitea 修正登录名。'

async function giteaAccess(
  orm: ServerOrm,
  box: SecretBox,
): Promise<{ baseUrl: string; token: string; org: string }> {
  const config = await readGiteaOrgConfig(orm, box)
  if (config.missing.length > 0)
    throw giteaOrgErrorFor(mapGiteaOrgProbe(config, { kind: 'config-missing' }))
  const issue = validateGiteaBaseUrl(config.giteaUrl)
  if (issue)
    throw giteaOrgErrorFor(mapGiteaOrgProbe(config, { kind: 'invalid-url', message: issue }))
  return {
    baseUrl: normalizeGiteaBaseUrl(config.giteaUrl),
    token: config.serviceToken,
    org: config.orgName,
  }
}

export async function convergeUser(orm: ServerOrm, box: SecretBox, userId: number): Promise<void> {
  const [user] = await orm.select().from(users).where(eq(users.id, userId)).limit(1)
  if (!user) return
  const access = await giteaAccess(orm, box)
  const record = await findGiteaUser(access.baseUrl, access.token, String(userId))
  if (!record) return
  const targetActive = user.status === 'active'
  const targetAdmin = user.isSuperAdmin
  if (record.active === targetActive && record.isAdmin === targetAdmin) return
  // 只有确实要 PATCH 时才要求 login_name：已经正确的用户不能被空登录名卡成永久失败。
  if (record.loginName === '')
    throw new GiteaConvergeError('gitea_user_update_failed', EMPTY_LOGIN_NAME_MESSAGE)
  try {
    const updated = await updateGiteaUser(access.baseUrl, access.token, record.username, {
      active: targetActive,
      admin: targetAdmin,
      loginName: record.loginName,
    })
    if (
      updated.active !== targetActive ||
      updated.isAdmin !== targetAdmin ||
      updated.loginName !== record.loginName
    )
      throw new GiteaConvergeError(
        'gitea_user_update_failed',
        '更新 Gitea 用户后读回不一致，请稍后重试。',
      )
  } catch (error) {
    if (error instanceof GiteaDeviceError) {
      if (error.code === 'gitea_user_not_found') return
      if (error.code === 'gitea_user_last_admin')
        throw new GiteaConvergeError('gitea_user_last_admin', LAST_ADMIN_MESSAGE)
      throw new GiteaConvergeError(error.code, error.message)
    }
    throw error
  }
}

export async function convergeComputer(
  orm: ServerOrm,
  box: SecretBox,
  computerId: number,
): Promise<void> {
  const [computer] = await orm
    .select(computerSafeColumns)
    .from(computers)
    .where(eq(computers.id, computerId))
    .limit(1)
  if (!computer || computer.deletedAt === null) return
  const access = await giteaAccess(orm, box)
  const owner = await findGiteaUser(access.baseUrl, access.token, String(computer.ownerUserId))
  if (!owner) return
  let tokens: Awaited<ReturnType<typeof listGiteaTokens>>
  try {
    tokens = await listGiteaTokens(access.baseUrl, access.token, owner.username, { stage: 'clear' })
  } catch (error) {
    if (error instanceof GiteaDeviceError && error.code === 'gitea_user_not_found') return
    throw error
  }
  const name = giteaDeviceTokenName(computerId)
  const matches = tokens.filter((token) => token.name === name)
  if (matches.length === 0) {
    if (tokens.truncated)
      throw new GiteaConvergeError(
        'gitea_token_revoke_failed',
        `该账号的 Gitea 令牌超过 1000 条，无法确认设备令牌是否存在；请在 Gitea 手动撤销 ${name}。`,
      )
    return
  }
  for (const token of matches) {
    await deleteGiteaToken(access.baseUrl, access.token, owner.username, token.id, {
      stage: 'clear',
    })
  }
}

export async function convergeTeam(orm: ServerOrm, box: SecretBox, teamId: number): Promise<void> {
  const result = await enqueueTeamSync(teamId, () =>
    syncTeam(orm, box, teamId, {
      deadline: Date.now() + GITEA_TEAM_SYNC_BUDGET_MS,
      createTeam: true,
    }),
  )
  if (result.error) throw new gitea.GiteaRepoError(result.error.code, result.error.message)
}

async function convergeDeletedRepo(
  orm: ServerOrm,
  box: SecretBox,
  repoId: number,
  deadline: number,
): Promise<void> {
  const [row] = await orm.select().from(repos).where(eq(repos.id, repoId)).limit(1)
  if (!row || row.deletedAt === null) return
  const access = await giteaAccess(orm, box)
  const ctx: gitea.GiteaCallContext = {
    baseUrl: access.baseUrl,
    token: access.token,
    org: access.org,
    deadline,
    fetchImpl: fetch,
  }
  try {
    let found: gitea.GiteaRepo | null = null
    if (row.giteaRepoId !== null) found = await gitea.getRepoById(ctx, Number(row.giteaRepoId))
    else if (row.giteaRepoName !== null) found = await gitea.getRepoByName(ctx, row.giteaRepoName)
    if (!found) return
    const repoName = found.name
    if (!found.archived) {
      await stopPushMirrorsForRepo({
        orm,
        box,
        repo: { giteaRepoName: repoName },
        deadline,
        noun: '代码库',
        failClosedOnConfig: true,
      })
    }
    await gitea.archiveRepo(ctx, repoName)
    const collaborators = await gitea.listRepoCollaborators(ctx, repoName)
    for (const collaborator of collaborators)
      await gitea.removeRepoCollaborator(ctx, repoName, collaborator.login)
    const repoTeams = await gitea.listRepoTeams(ctx, repoName)
    let blockedTeam: string | null = null
    for (const team of repoTeams) {
      if (team.permission === 'owner') continue
      if (team.includesAllRepositories) {
        blockedTeam ??= team.name
        continue
      }
      await gitea.detachRepoFromTeam(ctx, team.id, repoName)
    }
    if (blockedTeam !== null)
      throw new gitea.GiteaRepoError(
        'gitea_repo_state_invalid',
        `团队「${blockedTeam}」在 Gitea 可访问全部仓库，需先在 Gitea 调整该团队权限。`,
      )
  } catch (error) {
    const repoError = gitea.toGiteaRepoError(error)
    if (repoError.code === 'gitea_repo_missing') return
    throw repoError
  }
}

/**
 * 活库：先跑完整 syncRepo（改名 / 换团队 / 补成员 / detach 旧团队），
 * 再让它内部的协作者收敛收尾；missing 不重建，由 worker 出队。
 */
export async function convergeRepoRow(
  orm: ServerOrm,
  box: SecretBox,
  repoId: number,
  deadline: number,
): Promise<{ missing: boolean }> {
  const [row] = await orm.select().from(repos).where(eq(repos.id, repoId)).limit(1)
  if (!row) return { missing: false }
  if (row.deletedAt !== null) {
    await convergeDeletedRepo(orm, box, repoId, deadline)
    return { missing: false }
  }
  const result = await syncRepo(orm, box, repoId, {
    deadline,
    recreateMissing: false,
    detachOtherTeams: true,
    enqueueOnFailure: false,
    settleOutbox: false,
  })
  if (result.errorCode === 'gitea_repo_missing') return { missing: true }
  if (result.errorCode)
    throw new gitea.GiteaRepoError(
      result.errorCode,
      result.errorMessage ?? 'Gitea 仓库同步失败，请稍后重试。',
    )
  return { missing: false }
}
