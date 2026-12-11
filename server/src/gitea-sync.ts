import { and, eq, isNotNull, isNull, ne } from 'drizzle-orm'
import { type AuditActor, recordAudit } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { repos, teams } from './db/schema.js'
import type { GiteaOrgConfigRead } from './gitea-config.js'
import { normalizeGiteaBaseUrl, readGiteaOrgConfig, validateGiteaBaseUrl } from './gitea-config.js'
import {
  type GiteaOrgProbe,
  giteaOrgErrorFor,
  mapGiteaOrgProbe,
  probeGiteaOrg,
} from './gitea-org.js'
import * as gitea from './gitea-repo.js'
import { enqueueGiteaSync, readGiteaSyncRevision, settleGiteaSync } from './gitea-sync-outbox.js'
import {
  loadDesiredMembers,
  type MemberReconcile,
  reconcileTeamMembers,
} from './gitea-team-members.js'
import type { HandlerCtx } from './rpc.js'
import type { SecretBox } from './secret-box.js'
import { giteaRepoName, giteaTeamName } from './slug-name.js'

/**
 * 内置 Gitea 的收敛器：DB 目标态 -> Gitea 现状比对，差什么补什么。
 *
 * 顺序（设计 v8 §六 / §七）：
 * 1. 有 giteaRepoId 时先按 id 查仓库并校验归属组织：组织不符 / 归档 / 镜像 / 404
 *    在**任何写操作之前**失败，保证「仓库被转移」不产生改名 / 挂载 / 重建。
 * 2. ensureOrg -> ensureTeam（同名冲突绝不按名接管）。
 * 3. 建仓 / 复用遗留仓库 / 改名 / 空仓 README。
 * 4. 挂当前团队；换团队时先挂新、再移旧（只移我们 DB 有映射的团队，排除 Owners）。
 * 5. 先加负责人，再写映射 + gitUrl（负责人 pending 不阻塞，计入 pending）。
 * 6. 其余成员；失败保留 gitUrl，只写 giteaSyncError，重试继续收敛。
 *
 * 失败一律返回 errorCode + 已写 giteaSyncError，不向上抛（repo/create / update /
 * provision 都按「行 + 错误」返回）。未知错误归 gitea_provision_failed。
 */

export type SyncRepoOptions = {
  deadline: number
  recreateMissing?: boolean
  /** 只有 repo/update 换团队时传：先挂新团队，再移掉其它 DB 已映射团队（B5 才清残留）。 */
  detachOtherTeams?: boolean
  fetchImpl?: typeof fetch
  /** 只有 repo/provision 传：成功时与最终状态落库同事务写一条审计。 */
  audit?: { actor: AuditActor; ctx: HandlerCtx }
  /** worker 自己调用时不登记失败；由 worker 记 attempts/退避。 */
  enqueueOnFailure?: boolean
  /** worker 调用时先不销账；协作者收尾完成后由 worker 统一销账。 */
  settleOutbox?: boolean
}

export type SyncRepoResult = {
  errorCode: gitea.GiteaRepoErrorCode | null
  errorMessage?: string
  pendingUserIds: number[]
}

function nowMs(): number {
  return Date.now()
}

function branchOf(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value : 'main'
}

export async function markRepoMissing(
  orm: ServerOrm,
  repoId: number,
  message: string,
): Promise<void> {
  await writeSyncError(orm, repoId, message, true)
}

async function writeSyncError(
  orm: ServerOrm,
  repoId: number,
  message: string,
  clearGitUrl = false,
): Promise<void> {
  try {
    await orm
      .update(repos)
      .set({
        giteaSyncError: message,
        // 仓库丢失 / 归属或状态不符时，旧地址不再保证可用；清空后任务选择器与
        // task/create 会立即挡住，保留 giteaRepoId / giteaRepoName 作为重试锚点。
        ...(clearGitUrl ? { gitUrl: null } : {}),
        updatedAt: nowMs(),
      })
      .where(eq(repos.id, repoId))
  } catch (error) {
    console.error('[gitea] 写同步错误失败', { repoId, error })
  }
}

/**
 * 按名 GET / 409 重查到的仓库必须走与首次 GET 200 完全相同的接管校验：
 * 归属组织 / 归档 / 镜像、是否被另一 DB 行占用、是否是可复用的遗留空仓；
 * 名字被 301 改过则 PATCH 回目标名。任何一项不满足都报 name_conflict / state_invalid。
 */
async function adoptExistingRepo(
  orm: ServerOrm,
  ctx: gitea.GiteaCallContext,
  found: gitea.GiteaRepo,
  repoId: number,
  targetTeamId: number,
  targetRepoName: string,
): Promise<gitea.GiteaRepo> {
  assertRepoState(found, ctx.org)
  const [other] = await orm
    .select({ id: repos.id })
    .from(repos)
    .where(and(eq(repos.giteaRepoId, found.id), ne(repos.id, repoId)))
    .limit(1)
  if (other)
    throw new gitea.GiteaRepoError(
      'gitea_name_conflict',
      gitea.GITEA_REPO_MESSAGES.repoOwnedByOther(found.name),
    )
  if (!(await gitea.isReusableLeftoverRepo(ctx, found.name, targetTeamId)))
    throw new gitea.GiteaRepoError(
      'gitea_name_conflict',
      gitea.GITEA_REPO_MESSAGES.nameConflict(found.name, 'repo'),
    )
  if (found.name !== targetRepoName)
    return await gitea.renameRepo(ctx, found.name, targetRepoName, found.id)
  return found
}

export async function syncRepo(
  orm: ServerOrm,
  box: SecretBox,
  repoId: number,
  options: SyncRepoOptions,
): Promise<SyncRepoResult> {
  const pending = new Set<number>()
  let outboxRevision: number | null = null
  try {
    const [row] = await orm
      .select({ repo: repos, team: teams })
      .from(repos)
      .innerJoin(teams, eq(teams.id, repos.teamId))
      .where(eq(repos.id, repoId))
      .limit(1)
    if (!row || row.repo.deletedAt !== null)
      throw new gitea.GiteaRepoError('gitea_provision_failed', '代码库不存在或已删除')
    if (row.repo.repoType !== 'builtin_gitea')
      throw new gitea.GiteaRepoError('gitea_provision_failed', '只有内置 Gitea 代码库可以同步')
    if (row.team.deletedAt !== null)
      throw new gitea.GiteaRepoError('gitea_provision_failed', '归属团队已删除')

    outboxRevision =
      options.settleOutbox === false ? null : await readGiteaSyncRevision(orm, 'repo', repoId)
    const before = {
      giteaRepoName: row.repo.giteaRepoName,
      gitUrl: row.repo.gitUrl,
      branch: row.repo.branch,
      hasSyncError: row.repo.giteaSyncError !== null,
    }
    const config = await readGiteaOrgConfig(orm, box)
    if (config.missing.length > 0) throw giteaOrgConfigError(config, { kind: 'config-missing' })
    const urlIssue = validateGiteaBaseUrl(config.giteaUrl)
    if (urlIssue) throw giteaOrgConfigError(config, { kind: 'invalid-url', message: urlIssue })

    const ctx: gitea.GiteaCallContext = {
      baseUrl: normalizeGiteaBaseUrl(config.giteaUrl),
      token: config.serviceToken,
      org: config.orgName,
      deadline: options.deadline,
      fetchImpl: options.fetchImpl ?? fetch,
    }

    let existing: gitea.GiteaRepo | null = null
    let recreated = false

    // ── 1. 已有映射：先按 id 校验，失败时不产生任何写操作 ──
    if (row.repo.giteaRepoId !== null) {
      const byId = await gitea.getRepoById(ctx, Number(row.repo.giteaRepoId))
      if (!byId) {
        if (!options.recreateMissing)
          throw new gitea.GiteaRepoError(
            'gitea_repo_missing',
            gitea.GITEA_REPO_MESSAGES.repoMissing,
          )
        await orm
          .update(repos)
          .set({
            giteaRepoId: null,
            giteaRepoName: null,
            gitUrl: null,
            updatedAt: nowMs(),
          })
          .where(eq(repos.id, repoId))
        recreated = true
      } else {
        assertRepoState(byId, config.orgName)
        existing = byId
      }
    }

    // ── 2. 组织 / 团队 ──
    await gitea.ensureRepoOrg(ctx, config)

    const targetTeamName = giteaTeamName(row.team.name, Number(row.team.id))
    let giteaTeamId = row.team.giteaTeamId === null ? null : Number(row.team.giteaTeamId)
    let giteaTeamNameValue = row.team.giteaTeamName
    if (giteaTeamId !== null) {
      let currentTeam = await gitea.getTeam(ctx, giteaTeamId)
      if (!currentTeam) {
        giteaTeamId = null
        giteaTeamNameValue = null
      } else {
        if (currentTeam.name !== targetTeamName)
          currentTeam = await gitea.renameTeam(ctx, giteaTeamId, targetTeamName)
        currentTeam = await gitea.ensureTeamAccess(ctx, currentTeam)
        giteaTeamNameValue = currentTeam.name
      }
    }
    if (giteaTeamId === null) {
      const created = await gitea.createTeam(ctx, targetTeamName)
      giteaTeamId = created.id
      giteaTeamNameValue = created.name
    }
    await orm
      .update(teams)
      .set({ giteaTeamId, giteaTeamName: giteaTeamNameValue, updatedAt: nowMs() })
      .where(eq(teams.id, Number(row.team.id)))

    // ── 3. 仓库 ──
    const targetRepoName = giteaRepoName(row.repo.name, repoId)
    let repoName: string
    let repoDefaultBranch: string
    let repoEmpty: boolean
    let giteaRepoId: number
    if (existing) {
      let current = existing
      if (current.name !== targetRepoName)
        current = await gitea.renameRepo(ctx, current.name, targetRepoName, current.id)
      repoName = current.name
      repoDefaultBranch = current.defaultBranch
      repoEmpty = current.empty
      giteaRepoId = current.id
    } else {
      let found = await gitea.getRepoByName(ctx, targetRepoName)
      // 有过映射、Gitea 已没有：自动路径不重建，只有详情页显式 recreateMissing 才建。
      if (!found && row.repo.giteaRepoName !== null && !options.recreateMissing)
        throw new gitea.GiteaRepoError('gitea_repo_missing', gitea.GITEA_REPO_MESSAGES.repoMissing)
      if (!found) {
        const created = await gitea.createRepo(ctx, targetRepoName)
        if (created === 'conflict') {
          // 并发建仓 / 名字被非仓库对象占用：重查后仍不存在就是名字冲突，
          // 不能再报 provision_failed（否则界面会引导用户重试一个永远失败的动作）。
          found = await gitea.getRepoByName(ctx, targetRepoName)
          if (!found)
            throw new gitea.GiteaRepoError(
              'gitea_name_conflict',
              gitea.GITEA_REPO_MESSAGES.nameConflict(targetRepoName, 'repo'),
            )
        } else {
          found = created
        }
      }
      found = await adoptExistingRepo(orm, ctx, found, repoId, giteaTeamId, targetRepoName)
      repoName = found.name
      repoDefaultBranch = found.defaultBranch
      repoEmpty = found.empty
      giteaRepoId = found.id
    }

    if (repoEmpty) {
      const branch = repoDefaultBranch === '' ? 'main' : repoDefaultBranch
      await gitea.initRepoReadme(ctx, repoName, branch, row.repo.name)
      repoDefaultBranch = branch
      repoEmpty = false
    }

    // ── 4. 挂当前团队；换团队时先挂新、再移旧 ──
    await gitea.attachRepoToTeam(ctx, giteaTeamId, repoName, giteaRepoId)
    if (options.detachOtherTeams) await detachOtherMappedTeams(orm, ctx, repoName, giteaTeamId)

    // ── 5. 负责人先于 gitUrl，避免「页面正常但负责人进不去」 ──
    const ownerUserId = Number(row.team.ownerUserId)
    const ownerUsername = await gitea.resolveGiteaUsername(ctx, ownerUserId)
    if (ownerUsername) await gitea.addTeamMember(ctx, giteaTeamId, ownerUsername)
    else pending.add(ownerUserId)

    const branchToWrite =
      row.repo.gitUrl === null || recreated
        ? branchOf(repoDefaultBranch)
        : branchOf(row.repo.branch)
    const gitUrl = `${ctx.baseUrl}/${config.orgName}/${repoName}.git`
    // 本轮新建的远端仓库绑定了读到的目标名：期间库被并发改名时不能把旧名写回去，
    // 否则新执行会按旧名再建/再改，最终撞上同名仓库永久冲突。
    const writeWhere =
      existing === null
        ? and(eq(repos.id, repoId), isNull(repos.deletedAt), eq(repos.name, String(row.repo.name)))
        : and(eq(repos.id, repoId), isNull(repos.deletedAt))
    const [written] = await orm
      .update(repos)
      .set({
        giteaRepoId,
        giteaRepoName: repoName,
        branch: branchToWrite,
        gitUrl,
        giteaSyncError: null,
        updatedAt: nowMs(),
      })
      .where(writeWhere)
      .returning({ id: repos.id })
    if (!written) {
      // 库在收敛期间被删：撤销刚建/刚接管的远端仓库，避免无映射孤儿（按 id 校验，防 ABA）。
      await compensateOrphanRepo(ctx, giteaRepoId, repoName, giteaTeamId)
      return { errorCode: null, pendingUserIds: [...pending] }
    }

    // ── 6. 其余成员：按 DB 当前集合「加缺失、删多余」，与团队收敛共用一份实现 ──
    const desired = await loadDesiredMembers(orm, Number(row.team.id))
    const memberResult: MemberReconcile = { pendingLogins: [], membersAdded: 0, membersRemoved: 0 }
    const memberFailures: gitea.GiteaRepoError[] = []
    await reconcileTeamMembers(ctx, giteaTeamId, desired, memberResult, memberFailures)
    for (const item of memberResult.pendingLogins) pending.add(item.userId)
    if (memberFailures.length > 0) throw memberFailures[0] as gitea.GiteaRepoError

    await convergeLiveCollaborators(ctx, repoName, ownerUserId)

    // ── 7. 成功审计（只有 provision 传 audit）：与最终状态落库同事务 ──
    if (options.audit) {
      const actor = options.audit.actor
      const auditCtx = options.audit.ctx
      // 最终状态（映射 + gitUrl + 清 error）与成功审计同事务；成员已在上一步同步完，
      // 不放进事务，避免把网络调用包进 DB 事务。
      const mappingWritten = await orm.transaction(async (tx) => {
        const [written] = await tx
          .update(repos)
          .set({
            giteaRepoId,
            giteaRepoName: repoName,
            branch: branchToWrite,
            gitUrl,
            giteaSyncError: null,
            updatedAt: nowMs(),
          })
          .where(writeWhere)
          .returning({ id: repos.id })
        await recordAudit(tx, {
          action: 'repo/provision',
          targetType: 'repo',
          targetId: repoId,
          targetName: row.repo.name,
          actor,
          before,
          after: {
            giteaRepoName: repoName,
            gitUrl,
            branch: branchToWrite,
            recreated,
            pendingCount: pending.size,
          },
          sourceIp: auditCtx.sourceIp ?? null,
          requestId: auditCtx.requestId,
        })
        return written !== undefined
      })
      if (!mappingWritten) {
        await compensateOrphanRepo(ctx, giteaRepoId, repoName, giteaTeamId)
        return { errorCode: null, pendingUserIds: [...pending] }
      }
    }

    if (options.settleOutbox !== false && outboxRevision !== null)
      await settleGiteaSync(orm, 'repo', repoId, outboxRevision)
    return { errorCode: null, pendingUserIds: [...pending] }
  } catch (error) {
    const repoError = gitea.toGiteaRepoError(error)
    const clearGitUrl =
      repoError.code === 'gitea_repo_missing' || repoError.code === 'gitea_repo_state_invalid'
    await writeSyncError(orm, repoId, repoError.message, clearGitUrl)
    if (repoError.code === 'gitea_repo_missing') {
      // missing 不留在自动队列：重建要人决定。只清掉自己读到的那一版，避免删掉新工作。
      if (outboxRevision !== null) await settleGiteaSync(orm, 'repo', repoId, outboxRevision)
    } else if (options.enqueueOnFailure !== false) {
      await enqueueGiteaSync(orm, 'repo', repoId, { lastError: repoError.message })
    }
    console.warn('[gitea] 仓库同步失败', {
      repoId,
      code: repoError.code,
      detail: repoError.detail,
    })
    return {
      errorCode: repoError.code,
      errorMessage: repoError.message,
      pendingUserIds: [...pending],
    }
  }
}

function giteaOrgConfigError(config: GiteaOrgConfigRead, probe: GiteaOrgProbe): Error {
  return giteaOrgErrorFor(mapGiteaOrgProbe(config, probe))
}

/**
 * 建库前的只读预检：配置齐全 / 地址合法 / 令牌是管理员。
 *
 * 只拦「改配置前永远建不出来」的确定性错误（不落库）；不可达、组织 scope、
 * 组织不存在都放行到 syncRepo，由它落成「行 + giteaSyncError」供重试。
 * 不在这里调 ensureGiteaOrg：组织初始化属于同步，不能在插入前建组织。
 */
export async function preflightBuiltinGitea(
  orm: ServerOrm,
  box: SecretBox,
  deadline: number,
): Promise<void> {
  const config = await readGiteaOrgConfig(orm, box)
  if (config.missing.length > 0) throw giteaOrgConfigError(config, { kind: 'config-missing' })
  const issue = validateGiteaBaseUrl(config.giteaUrl)
  if (issue) throw giteaOrgConfigError(config, { kind: 'invalid-url', message: issue })
  const status = await probeGiteaOrg(config, {
    timeoutMs: Math.max(1, gitea.callTimeoutMs(deadline)),
  })
  if (status.state === 'not-configured' || status.state === 'config-invalid')
    throw giteaOrgErrorFor(status)
  if (
    status.state === 'no-permission' &&
    (status.reason === 'token-rejected' || status.reason === 'not-admin')
  )
    throw giteaOrgErrorFor(status)
}

/** 库已被并发删除时，按远端 id 校验后把它从团队摘掉并归档，避免留下无映射孤儿仓库。 */
async function compensateOrphanRepo(
  ctx: gitea.GiteaCallContext,
  remoteId: number,
  remoteName: string,
  teamId: number,
): Promise<void> {
  try {
    const found = await gitea.getRepoById(ctx, remoteId)
    if (!found || found.name !== remoteName) return
    await gitea.detachRepoFromTeam(ctx, teamId, remoteName)
    await gitea.archiveRepo(ctx, remoteName)
  } catch (error) {
    console.warn('[gitea] 删除竞态补偿失败', { remoteId, remoteName, error })
  }
}

/** 活库协作者收敛：负责人 admin，其他协作者全部删除；负责人没账号时只清其他人。 */
async function convergeLiveCollaborators(
  ctx: gitea.GiteaCallContext,
  repoName: string,
  ownerUserId: number,
): Promise<void> {
  const owner = await gitea.resolveGiteaUsername(ctx, ownerUserId)
  const ownerLogin = owner?.toLowerCase() ?? null
  if (owner) {
    const permission = await gitea.getRepoCollaboratorPermission(ctx, repoName, owner)
    if (permission !== 'admin') await gitea.putRepoCollaborator(ctx, repoName, owner, 'admin')
  }
  const collaborators = await gitea.listRepoCollaborators(ctx, repoName)
  for (const collaborator of collaborators) {
    if (ownerLogin !== null && collaborator.login.toLowerCase() === ownerLogin) continue
    await gitea.removeRepoCollaborator(ctx, repoName, collaborator.login)
  }
}

function assertRepoState(repo: gitea.GiteaRepo, orgName: string): void {
  if (repo.ownerLogin !== orgName)
    throw new gitea.GiteaRepoError(
      'gitea_repo_state_invalid',
      gitea.GITEA_REPO_MESSAGES.repoStateInvalid(`仓库已不在配置的组织「${orgName}」`),
    )
  if (repo.archived)
    throw new gitea.GiteaRepoError(
      'gitea_repo_state_invalid',
      gitea.GITEA_REPO_MESSAGES.repoStateInvalid('仓库已归档'),
    )
  if (repo.mirror)
    throw new gitea.GiteaRepoError(
      'gitea_repo_state_invalid',
      gitea.GITEA_REPO_MESSAGES.repoStateInvalid('仓库是拉取镜像'),
    )
}

/**
 * 换团队：先挂新（已在上一步），再把「仓库团队列表里、非 Owners、且命中我们 DB 映射、
 * 且不是当前团队」的旧团队移掉。只在存在其它映射团队时才查列表，避免每次同步多一次请求。
 */
export async function detachOtherMappedTeams(
  orm: ServerOrm,
  ctx: gitea.GiteaCallContext,
  repoName: string,
  currentTeamId: number,
): Promise<number> {
  const mapped = await orm
    .select({ id: teams.giteaTeamId })
    .from(teams)
    .where(isNotNull(teams.giteaTeamId))
  const mappedIds = new Set(
    mapped.map((row) => Number(row.id)).filter((id) => id !== currentTeamId),
  )
  if (mappedIds.size === 0) return 0
  const repoTeams = await gitea.listRepoTeams(ctx, repoName)
  let detached = 0
  for (const team of repoTeams) {
    if (team.includesAllRepositories) continue
    if (team.id === currentTeamId) continue
    if (!mappedIds.has(team.id)) continue
    await gitea.detachRepoFromTeam(ctx, team.id, repoName)
    detached += 1
  }
  return detached
}
