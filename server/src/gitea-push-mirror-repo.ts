import { type AuditFields, recordAuditStandalone } from './audit.js'
import type { ServerOrm } from './db/database.js'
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
import { loadMirrorRepo, type MirrorRepo, withRepoMirrorLock } from './gitea-push-mirror-lock.js'
import { validatePushMirrorUrl } from './gitea-push-mirror-mapping.js'
import { buildView, triggerSync } from './gitea-push-mirror-sync.js'
import { type GiteaRepo, getRepoById, getRepoByName } from './gitea-repo.js'
import { RpcError } from './rpc.js'
import type { SecretBox } from './secret-box.js'

/** 只读取视图/触发同步用：调用方手里已有的代码库行，Gitea 字段可能还没就绪。 */
export interface MirrorRepoTarget {
  id: number
  giteaRepoName: string | null
  giteaRepoId: number | null
}

// ── 审计（写失败只记日志，不回滚已完成的 Gitea 操作） ──

async function writeMirrorAudit(
  orm: ServerOrm,
  input: {
    action: 'repo/pushMirrorAdd' | 'repo/pushMirrorDelete'
    repo: MirrorRepo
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

/**
 * 按 id 定位镜像所属仓库：改名并发时按旧名查会 404，映射过的库以 giteaRepoId 为准。
 * 只有从未映射过的行才退回按名查。
 */
async function resolveMirrorRepo(
  ctx: Parameters<typeof getRepoById>[0],
  repo: { giteaRepoId: number | null; giteaRepoName: string | null },
): Promise<GiteaRepo | null> {
  if (repo.giteaRepoId !== null) return await getRepoById(ctx, Number(repo.giteaRepoId))
  if (repo.giteaRepoName === null) return null
  return await getRepoByName(ctx, String(repo.giteaRepoName))
}

// ── RPC 入口 ──

export async function readRepoPushMirrorView(params: {
  orm: ServerOrm
  box: SecretBox
  repo: MirrorRepoTarget
}): Promise<RepoPushMirrorView> {
  const repoId = Number(params.repo.id)
  if (params.repo.giteaRepoName === null || params.repo.giteaRepoId === null) throw repoNotReady()
  const ctx = await createCallContext(
    params.orm,
    params.box,
    Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
  )
  try {
    const found = await resolveMirrorRepo(ctx, params.repo)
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
  /** 只用 id：拿到代码同步锁后会重读该行，不信任调用方读到的快照。 */
  repo: { id: number }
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

  const added = await withRepoMirrorLock(Number(params.repo.id), async () => {
    // 等锁期间库可能已被删除/改名：拿到锁后重读一行，后面的 Gitea 调用都针对这次读到的对象。
    const repo = await loadMirrorRepo(params.orm, Number(params.repo.id))
    const ctx = await createCallContext(
      params.orm,
      params.box,
      Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
    )
    const found = await resolveMirrorRepo(ctx, repo)
    if (!found) throw repoMissing('添加前按 id/名查询返回 404')
    if (found.archived) throw archived()
    const existing = await listMirrorsOrDisabled(ctx, found.name)
    // 顺序重复添加：同一 URL 已存在就按已达成返回，不再建第二条。
    const duplicate = existing.find((mirror) => mirror.remoteAddress === url)
    if (duplicate !== undefined)
      return { repo, mirrors: existing, createdRemoteName: duplicate.remoteName, duplicate: true }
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
    return { repo, mirrors, createdRemoteName, duplicate: false }
  })

  if (!added.duplicate)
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
  /** 只用 id：拿到代码同步锁后会重读该行。 */
  repo: { id: number }
  remoteName: string
  audit: PushMirrorAuditContext
}): Promise<RepoPushMirrorView> {
  const deleted = await withRepoMirrorLock(Number(params.repo.id), async () => {
    const repo = await loadMirrorRepo(params.orm, Number(params.repo.id))
    const ctx = await createCallContext(
      params.orm,
      params.box,
      Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
    )
    const found = await resolveMirrorRepo(ctx, repo)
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
  repo: MirrorRepoTarget
}): Promise<{ started: boolean; queued: boolean }> {
  if (params.repo.giteaRepoName === null || params.repo.giteaRepoId === null) throw repoNotReady()
  const ctx = await createCallContext(
    params.orm,
    params.box,
    Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS,
  )
  try {
    const found = await resolveMirrorRepo(ctx, params.repo)
    if (!found) throw repoMissing('同步前按 id/名查询返回 404')
    if (found.archived) throw archived()
    const mirrors = await listMirrorsOrDisabled(ctx, found.name)
    if (mirrors.length === 0) throw notConfigured()
  } catch (error) {
    throw toGiteaPushMirrorError(error)
  }
  return triggerSync(params.orm, params.box, Number(params.repo.id))
}
