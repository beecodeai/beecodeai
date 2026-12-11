import { and, eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos, teams } from './db/schema.js'
import { convergeDeletedRepo } from './gitea-converge.js'
import { acquireRepoMirrorLock } from './gitea-push-mirror-lock.js'
import { GITEA_REPO_MESSAGES } from './gitea-repo.js'
import { type SyncRepoResult, syncRepo } from './gitea-sync.js'
import { readGiteaSyncRevision, settleGiteaSync } from './gitea-sync-outbox.js'
import { type SyncTeamResult, syncTeam } from './gitea-team-sync.js'
import { teamMemberUserIds } from './repo-visibility.js'
import type { SecretBox } from './secret-box.js'

/**
 * 收敛执行器：本地事务提交后，把 DB 目标态幂等地收敛到 Gitea。
 *
 * 每次收敛记录「期望状态快照 + outbox revision」，执行完再读一遍比较：
 * - 任一变化说明期间有并发变更，按最新状态重来；
 * - 都没变才按 revision CAS 销账。
 * 不依赖进程内串行，也不会被别的收敛销账后留下永久旧值。
 */

const MIN_ROUND_GAP_MS = 20

function msOf(value: unknown): number | null {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number') return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isNaN(parsed) ? null : parsed
  }
  return null
}

type RepoSnapshot = {
  name: string
  teamId: number
  repoType: string
  deletedAt: number | null
  teamName: string
  teamOwner: number
  members: number[]
}

type TeamSnapshot = {
  name: string
  owner: number
  deletedAt: number | null
  members: number[]
  repos: {
    id: number
    name: string
    teamId: number
    deletedAt: number | null
    giteaRepoName: string | null
  }[]
}

async function readRepoSnapshot(orm: ServerOrm, repoId: number): Promise<RepoSnapshot | null> {
  const [row] = await orm
    .select({ repo: repos, team: teams })
    .from(repos)
    .innerJoin(teams, eq(teams.id, repos.teamId))
    .where(eq(repos.id, repoId))
    .limit(1)
  if (!row) return null
  const members = [...(await teamMemberUserIds(orm, Number(row.team.id)))].sort((a, b) => a - b)
  return {
    name: String(row.repo.name),
    teamId: Number(row.repo.teamId),
    repoType: String(row.repo.repoType),
    deletedAt: msOf(row.repo.deletedAt),
    teamName: String(row.team.name),
    teamOwner: Number(row.team.ownerUserId),
    members,
  }
}

async function readTeamSnapshot(orm: ServerOrm, teamId: number): Promise<TeamSnapshot | null> {
  const [team] = await orm.select().from(teams).where(eq(teams.id, teamId)).limit(1)
  if (!team) return null
  const members = [...(await teamMemberUserIds(orm, teamId))].sort((a, b) => a - b)
  const repoRows = await orm
    .select({
      id: repos.id,
      name: repos.name,
      teamId: repos.teamId,
      deletedAt: repos.deletedAt,
      giteaRepoName: repos.giteaRepoName,
    })
    .from(repos)
    .where(and(eq(repos.teamId, teamId), eq(repos.repoType, 'builtin_gitea')))
  const sorted = repoRows
    .map((row) => ({
      id: Number(row.id),
      name: String(row.name),
      teamId: Number(row.teamId),
      deletedAt: msOf(row.deletedAt),
      giteaRepoName: row.giteaRepoName === null ? null : String(row.giteaRepoName),
    }))
    .sort((a, b) => a.id - b.id)
  return {
    name: String(team.name),
    owner: Number(team.ownerUserId),
    deletedAt: msOf(team.deletedAt),
    members,
    repos: sorted,
  }
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function timeoutResult(): SyncRepoResult {
  return {
    errorCode: 'gitea_unreachable',
    errorMessage: GITEA_REPO_MESSAGES.timeout,
    pendingUserIds: [],
  }
}

/** 请求内/手动触发的仓库收敛：等到「应用后状态与 revision 都没变」才返回。 */
export async function convergeRepoNow(
  orm: ServerOrm,
  box: SecretBox,
  repoId: number,
  options: {
    deadline: number
    recreateMissing?: boolean
    audit?: Parameters<typeof syncRepo>[3]['audit']
    /** 调用方已经持有同库窄锁（repo/delete）时传 false，避免自等待。 */
    acquireMirrorLock?: boolean
  },
): Promise<SyncRepoResult> {
  let attempt = 0
  for (;;) {
    const revision = await readGiteaSyncRevision(orm, 'repo', repoId)
    const before = await readRepoSnapshot(orm, repoId)
    if (before === null) {
      if (revision !== null) await settleGiteaSync(orm, 'repo', repoId, revision)
      return { errorCode: null, pendingUserIds: [] }
    }
    let result: SyncRepoResult
    if (before.deletedAt !== null) {
      // 删除/归档与镜像增删共用一把窄锁；worker 收敛删除时必须自己取。
      const release =
        options.acquireMirrorLock === false ? null : await acquireRepoMirrorLock(repoId)
      try {
        await convergeDeletedRepo(orm, box, repoId, options.deadline)
      } finally {
        release?.()
      }
      result = { errorCode: null, pendingUserIds: [] }
    } else {
      result = await syncRepo(orm, box, repoId, {
        deadline: options.deadline,
        ...(options.recreateMissing === undefined
          ? {}
          : { recreateMissing: options.recreateMissing }),
        // 审计只写第一轮：并发重跑不应该重复写同一次 provision 审计。
        ...(attempt === 0 && options.audit !== undefined ? { audit: options.audit } : {}),
        detachOtherTeams: true,
        enqueueOnFailure: false,
        settleOutbox: false,
      })
    }
    attempt += 1
    if (result.errorCode) {
      // 失败也可能只是「执行期间目标态被并发改了」（例如并发改名导致 rename 404）：
      // 先重读快照，变了就按最新状态重跑，不把瞬时冲突当成永久丢失。
      const afterFailure = await readRepoSnapshot(orm, repoId)
      if (!same(before, afterFailure) && Date.now() + MIN_ROUND_GAP_MS < options.deadline)
        continue
      // missing 需要人决定重建，不留在自动队列；其它失败保留行给 worker 退避重试。
      if (result.errorCode === 'gitea_repo_missing' && revision !== null)
        await settleGiteaSync(orm, 'repo', repoId, revision)
      return result
    }
    const afterRevision = await readGiteaSyncRevision(orm, 'repo', repoId)
    const after = await readRepoSnapshot(orm, repoId)
    if (afterRevision === revision && same(before, after)) {
      if (afterRevision !== null) await settleGiteaSync(orm, 'repo', repoId, afterRevision)
      return result
    }
    if (Date.now() + MIN_ROUND_GAP_MS >= options.deadline) return timeoutResult()
  }
}

/** 请求内/手动触发的团队收敛：与仓库收敛同构。 */
export async function convergeTeamNow(
  orm: ServerOrm,
  box: SecretBox,
  teamId: number,
  options: { deadline: number; createTeam: boolean },
): Promise<SyncTeamResult> {
  for (;;) {
    const revision = await readGiteaSyncRevision(orm, 'team', teamId)
    const before = await readTeamSnapshot(orm, teamId)
    if (before === null) {
      if (revision !== null) await settleGiteaSync(orm, 'team', teamId, revision)
      return {
        skipped: 'no-team',
        teamCreated: false,
        membersAdded: 0,
        membersRemoved: 0,
        reposAttached: 0,
        staleReposRemoved: 0,
        pendingLogins: [],
        error: null,
      }
    }
    const result = await syncTeam(orm, box, teamId, {
      deadline: options.deadline,
      createTeam: options.createTeam,
    })
    if (result.error) return result
    const afterRevision = await readGiteaSyncRevision(orm, 'team', teamId)
    const after = await readTeamSnapshot(orm, teamId)
    if (afterRevision === revision && same(before, after)) {
      if (afterRevision !== null) await settleGiteaSync(orm, 'team', teamId, afterRevision)
      return result
    }
    if (Date.now() + MIN_ROUND_GAP_MS >= options.deadline)
      return {
        ...result,
        error: { code: 'gitea_unreachable', message: GITEA_REPO_MESSAGES.timeout },
      }
  }
}