import { eq } from 'drizzle-orm'
import { type AuditFields, recordAuditStandalone } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { repos, teams } from './db/schema.js'
import {
  createCallContext,
  createGiteaPushMirror,
  deleteGiteaPushMirror,
  listMirrorsOrDisabled,
} from './gitea-push-mirror-client.js'
import {
  archived,
  GITEA_PUSH_MIRROR_BUDGET_MS,
  type GiteaPushMirror,
  GiteaPushMirrorError,
  notConfigured,
  type PushMirrorAuditContext,
  type RepoPushMirrorView,
  repoMissing,
  repoNotReady,
  toGiteaPushMirrorError,
} from './gitea-push-mirror-contract.js'
import { validatePushMirrorUrl } from './gitea-push-mirror-mapping.js'
import { buildView, triggerSync } from './gitea-push-mirror-sync.js'
import { getRepoByName } from './gitea-repo.js'
import { RpcError } from './rpc.js'
import type { SecretBox } from './secret-box.js'

type RepoRow = typeof repos.$inferSelect

// ── 数据库行锁（顺序 team → repo；与 repo/delete、team/delete 共用） ──

async function withMirrorLock<T>(
  orm: ServerOrm,
  repoId: number,
  run: (repo: RepoRow) => Promise<T>,
): Promise<T> {
  const [preview] = await orm
    .select({ teamId: repos.teamId })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  if (!preview) throw new RpcError('ObjectNotFound', '对象不存在')
  const teamId = Number(preview.teamId)
  return await orm.transaction(async (tx) => {
    await tx.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId)).for('share')
    const [repo] = await tx.select().from(repos).where(eq(repos.id, repoId)).for('update')
    if (!repo || repo.deletedAt !== null) throw new RpcError('ObjectNotFound', '对象不存在')
    if (repo.repoType !== 'builtin_gitea')
      throw new RpcError('InvalidParams', '只有内置 Gitea 代码库支持代码同步')
    if (repo.giteaRepoName === null || repo.giteaRepoId === null) throw repoNotReady()
    return await run(repo)
  })
}

// ── 审计（写失败只记日志，不回滚已完成的 Gitea 操作） ──

async function writeMirrorAudit(
  orm: ServerOrm,
  input: {
    action: 'repo/pushMirrorAdd' | 'repo/pushMirrorDelete'
    repo: RepoRow
    audit: PushMirrorAuditContext
    before: AuditFields | null
    after: AuditFields | null
  },
): Promise<void> {
  try {
    await recordAuditStandalone(orm, {
      action: input.action,
      targetType: 'repo',
      targetId: input.repo.id,
      targetName: input.repo.name,
      actor: input.audit.actor,
      before: input.before,
      after: input.after,
      sourceIp: input.audit.sourceIp,
      requestId: input.audit.requestId,
    })
  } catch (error) {
    console.error('[gitea] 写代码同步审计失败', { repoId: input.repo.id, error })
  }
}

// ── RPC 入口 ──

export async function readRepoPushMirrorView(params: {
  orm: ServerOrm
  box: SecretBox
  repo: RepoRow
}): Promise<RepoPushMirrorView> {
  const repoId = Number(params.repo.id)
  if (params.repo.giteaRepoName === null || params.repo.giteaRepoId === null) throw repoNotReady()
  const ctx = await createCallContext(
    params.orm,
    params.box,
    Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
  )
  try {
    const found = await getRepoByName(ctx, String(params.repo.giteaRepoName))
    // Gitea 仓不存在：正常返回 repoMissing，其它页签不受影响。
    if (!found) return buildView(repoId, true, false, [])
    const mirrors = await listMirrorsOrDisabled(ctx, found.name)
    return buildView(repoId, false, found.archived, mirrors)
  } catch (error) {
    throw toGiteaPushMirrorError(error)
  }
}

export async function addRepoPushMirror(params: {
  orm: ServerOrm
  box: SecretBox
  repo: RepoRow
  url: string
  username: string
  token: string
  audit: PushMirrorAuditContext
}): Promise<RepoPushMirrorView> {
  const validated = validatePushMirrorUrl(params.url)
  if ('error' in validated)
    throw new GiteaPushMirrorError(validated.error.code, validated.error.message)
  const url = validated.url
  const username = params.username.trim()
  if (username === '')
    throw new RpcError(
      'InvalidParams',
      '请填写用户名（GitHub 可填任意非空值，常用 x-access-token）',
    )
  if (params.token === '') throw new RpcError('InvalidParams', '请填写访问令牌')

  const added = await withMirrorLock(params.orm, Number(params.repo.id), async (repo) => {
    const ctx = await createCallContext(
      params.orm,
      params.box,
      Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
    )
    const found = await getRepoByName(ctx, String(repo.giteaRepoName))
    if (!found) throw repoMissing('添加前按名查询返回 404')
    if (found.archived) throw archived()
    const existing = await listMirrorsOrDisabled(ctx, found.name)
    const created = await createGiteaPushMirror(ctx, found.name, {
      url,
      username,
      token: params.token,
    })
    let mirrors = existing
    let createdRemoteName: string | null = null
    if (created !== null) {
      createdRemoteName = created.remoteName
      mirrors = mergeMirror(existing, created)
    } else {
      // 创建返回 2xx 但响应体读不出 remote_name：补拉一次列表确认，失败只记日志，
      // 不把「已创建」误报成失败（重试会重复添加，合同接受列表里出现两条）。
      console.warn('[gitea] push mirror 创建响应无法解析 remote_name', { repoId: repo.id })
      try {
        mirrors = await listMirrorsOrDisabled(ctx, found.name)
        createdRemoteName =
          mirrors.find((mirror) => !existing.some((old) => old.remoteName === mirror.remoteName))
            ?.remoteName ?? null
      } catch (error) {
        console.error('[gitea] push mirror 创建后补拉列表失败', { repoId: repo.id, error })
      }
    }
    return { repo, mirrors, createdRemoteName }
  })

  await writeMirrorAudit(params.orm, {
    action: 'repo/pushMirrorAdd',
    repo: added.repo,
    audit: params.audit,
    before: null,
    after: {
      url,
      // 拿不到 remote_name 时留空串，不猜；审计照样记录这次添加。
      remoteName: added.createdRemoteName ?? '',
      username,
    },
  })
  // 后台触发一次同步全部；已有任务在跑就排队，当前结束后再跑一次。
  triggerSync(params.orm, params.box, Number(added.repo.id))
  return buildView(Number(added.repo.id), false, false, added.mirrors)
}

function mergeMirror(existing: GiteaPushMirror[], created: GiteaPushMirror): GiteaPushMirror[] {
  const rest = existing.filter((mirror) => mirror.remoteName !== created.remoteName)
  return [...rest, created]
}

export async function deleteRepoPushMirror(params: {
  orm: ServerOrm
  box: SecretBox
  repo: RepoRow
  remoteName: string
  audit: PushMirrorAuditContext
}): Promise<RepoPushMirrorView> {
  const deleted = await withMirrorLock(params.orm, Number(params.repo.id), async (repo) => {
    const ctx = await createCallContext(
      params.orm,
      params.box,
      Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
    )
    const found = await getRepoByName(ctx, String(repo.giteaRepoName))
    if (!found) return { repo, repoMissing: true, archived: false, target: null, mirrors: [] }
    const mirrors = await listMirrorsOrDisabled(ctx, found.name)
    const target = mirrors.find((mirror) => mirror.remoteName === params.remoteName) ?? null
    if (target !== null) await deleteGiteaPushMirror(ctx, found.name, params.remoteName)
    return {
      repo,
      repoMissing: false,
      archived: found.archived,
      target,
      mirrors: mirrors.filter((mirror) => mirror.remoteName !== params.remoteName),
    }
  })

  if (deleted.target !== null)
    await writeMirrorAudit(params.orm, {
      action: 'repo/pushMirrorDelete',
      repo: deleted.repo,
      audit: params.audit,
      before: { url: deleted.target.remoteAddress, remoteName: deleted.target.remoteName },
      after: null,
    })
  return buildView(Number(deleted.repo.id), deleted.repoMissing, deleted.archived, deleted.mirrors)
}

/** 触发后台同步全部：先确认有镜像且仓库可用，再立即返回（不等 Gitea 同步完成）。 */
export async function startRepoPushMirrorSync(params: {
  orm: ServerOrm
  box: SecretBox
  repo: RepoRow
}): Promise<{ started: boolean; queued: boolean }> {
  if (params.repo.giteaRepoName === null || params.repo.giteaRepoId === null) throw repoNotReady()
  const ctx = await createCallContext(
    params.orm,
    params.box,
    Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
  )
  try {
    const found = await getRepoByName(ctx, String(params.repo.giteaRepoName))
    if (!found) throw repoMissing('同步前按名查询返回 404')
    if (found.archived) throw archived()
    const mirrors = await listMirrorsOrDisabled(ctx, found.name)
    if (mirrors.length === 0) throw notConfigured()
  } catch (error) {
    throw toGiteaPushMirrorError(error)
  }
  return triggerSync(params.orm, params.box, Number(params.repo.id))
}
