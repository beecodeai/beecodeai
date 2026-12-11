import { and, eq, isNotNull } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos } from './db/schema.js'
import {
  createCallContext,
  deleteGiteaPushMirror,
  listMirrorsOrDisabled,
} from './gitea-push-mirror-client.js'
import {
  archived,
  type GiteaPushMirror,
  GiteaPushMirrorError,
  toGiteaPushMirrorError,
} from './gitea-push-mirror-contract.js'
import { withRepoMirrorLock } from './gitea-push-mirror-lock.js'
import { type GiteaCallContext, getRepoByName } from './gitea-repo.js'
import type { SecretBox } from './secret-box.js'

// ── 删除代码库 / 团队前停全部 mirror（fail-closed） ──

function mirrorHost(address: string): string {
  try {
    return new URL(address).host
  } catch {
    return address
  }
}

export type PushMirrorStopReason =
  | 'unreachable'
  | 'token'
  | 'disabled'
  | 'config'
  | 'archived'
  | 'mirror'
  | 'failed'

export function pushMirrorStopMessage(
  reason: PushMirrorStopReason,
  noun: string,
  host?: string,
): string {
  switch (reason) {
    case 'unreachable':
      return `无法连接 Gitea，${noun}未删除；请先恢复 Gitea 再重试。`
    case 'token':
      return `Gitea 服务令牌无效，${noun}未删除；请联系管理员修复配置。`
    case 'disabled':
      return `Gitea 镜像功能已关闭，${noun}未删除；请先开启再重试。`
    // 未配置 / 地址非法时读不到配置，也停不了 mirror：要用户去修配置，
    // 不能说成「请先在 Gitea 删除该镜像」——那会把排障引到错误的方向。
    case 'config':
      return `Gitea 配置不可用，无法停止代码同步，${noun}未删除；请联系管理员检查 Gitea 配置后重试。`
    case 'archived':
      return 'Gitea 仓库已归档，无法停止镜像；请先取消归档或由管理员处理。'
    case 'mirror':
      return `代码同步「${host ?? '未知目标'}」停止失败，${noun}未删除；请重试或先在 Gitea 删除该镜像。`
    case 'failed':
      return `停止代码同步失败，${noun}未删除；请重试或先在 Gitea 删除该镜像。`
  }
}

function stopReasonOf(error: GiteaPushMirrorError): PushMirrorStopReason | null {
  if (error.code === 'gitea_push_mirror_disabled') return 'disabled'
  if (error.code === 'gitea_not_configured' || error.code === 'gitea_config_incomplete')
    return 'config'
  if (error.code === 'gitea_push_mirror_repo_archived') return 'archived'
  if (error.code === 'gitea_unreachable') return 'unreachable'
  if (error.code === 'gitea_service_token_invalid') return 'token'
  return null
}

function stopFailed(
  error: GiteaPushMirrorError,
  noun: string,
  host?: string,
): GiteaPushMirrorError {
  const reason = stopReasonOf(error)
  // 知道是哪个目标（逐条 DELETE 失败）时给出 host，方便用户去 Gitea 手工删；
  // 否则用通用文案，不编造目标。
  const message =
    reason !== null
      ? pushMirrorStopMessage(reason, noun, host)
      : pushMirrorStopMessage(host === undefined ? 'failed' : 'mirror', noun, host)
  return new GiteaPushMirrorError('gitea_push_mirror_stop_failed', message, error.detail)
}

/**
 * 停掉一个代码库的全部 mirror。返回表示已确认没有仍在推送的 mirror。
 *
 * - 仓库不存在（含 giteaRepoName 为空）→ 按已停止处理（合同 §十.4）。
 * - 已归档 → 默认 fail-closed；但库在本产品里已软删时按已停止处理（见 repoDeleted）。
 * - Gitea 不可达 / 令牌失效 / 镜像功能关闭 / 任一条删除失败 → gitea_push_mirror_stop_failed，
 *   调用方必须中止 DB 删除。
 * - Gitea 未配置 / 地址非法（读不到配置）→ 默认按没有可停的 mirror 处理；传
 *   failClosedOnConfig（删代码库、已删库收尾）时失败，避免 mirror 无人可见地继续外发。
 */
export async function stopPushMirrorsForRepo(params: {
  orm: ServerOrm
  box: SecretBox
  repo: { giteaRepoName: string | null }
  deadline: number
  noun?: string
  /** 代码库删除 / 已删库收尾：配置缺失必须失败，不能按“没有 mirror”跳过。 */
  failClosedOnConfig?: boolean
  /**
   * 该库在本产品里已软删（团队删除、已删库收尾传 true；删一个活库传 false）。
   *
   * 为什么需要它：删库只软删并保留 giteaRepoName，后台收敛会在停镜像后归档 Gitea 仓库；
   * 之后删团队（要求该团队没有未软删库）必然撞到「已归档」，而软删库在界面上没有取消归档
   * 的入口——不放行就是团队永久删不掉。库已不在产品里、远端仓库已归档，等于没有需要停的
   * mirror，所以按已停止处理。活库归档仍然 fail-closed。
   */
  repoDeleted?: boolean
}): Promise<void> {
  const repoName = params.repo.giteaRepoName
  if (repoName === null) return
  const noun = params.noun ?? '代码库'
  let ctx: GiteaCallContext
  try {
    ctx = await createCallContext(params.orm, params.box, params.deadline)
  } catch (error) {
    const mapped = toGiteaPushMirrorError(error)
    // 合同 §十.4 的 fail-closed 只覆盖 Gitea 不可达 / 令牌失效 / 镜像关闭；
    // 未配置或地址非法时本部署没有可用的内置 Gitea，读不到也停不了 mirror，
    // 按「没有可停的 mirror」处理，否则没配 Gitea 的部署永远删不了团队。
    if (mapped.code === 'gitea_not_configured' || mapped.code === 'gitea_config_incomplete') {
      if (params.failClosedOnConfig) throw stopFailed(mapped, noun)
      console.warn('[gitea] Gitea 配置不可用，跳过停止代码同步', {
        repoName: params.repo.giteaRepoName,
        code: mapped.code,
      })
      return
    }
    throw stopFailed(mapped, noun)
  }
  let mirrors: GiteaPushMirror[]
  try {
    const found = await getRepoByName(ctx, repoName)
    if (!found) return
    if (found.archived) {
      if (params.repoDeleted === true) {
        // 归档且库已软删：按已停止处理。留一条 warn，排查「归档仓库是否还有残留 mirror」时有迹可循。
        console.warn('[gitea] 代码库已软删且 Gitea 仓库已归档，按已停止处理', { repoName })
        return
      }
      throw archived()
    }
    mirrors = await listMirrorsOrDisabled(ctx, found.name)
  } catch (error) {
    const mapped = toGiteaPushMirrorError(error)
    if (mapped.code === 'gitea_repo_missing') return
    throw stopFailed(mapped, noun)
  }
  for (const mirror of mirrors) {
    try {
      await deleteGiteaPushMirror(ctx, repoName, mirror.remoteName)
    } catch (error) {
      throw stopFailed(toGiteaPushMirrorError(error), noun, mirrorHost(mirror.remoteAddress))
    }
  }
}

/** 删除团队前停掉该团队全部内置库的 mirror（含已软删库，防历史残留）。 */
export async function stopPushMirrorsForTeam(params: {
  orm: ServerOrm
  box: SecretBox
  teamId: number
  deadline: number
}): Promise<void> {
  const rows = await params.orm
    .select({ id: repos.id, giteaRepoName: repos.giteaRepoName, deletedAt: repos.deletedAt })
    .from(repos)
    .where(
      and(
        eq(repos.teamId, params.teamId),
        eq(repos.repoType, 'builtin_gitea'),
        isNotNull(repos.giteaRepoName),
      ),
    )
  for (const row of rows) {
    // 每个库单独持代码同步锁：同一个库的停镜像要与并发的增删镜像互斥。
    await withRepoMirrorLock(Number(row.id), () =>
      stopPushMirrorsForRepo({
        orm: params.orm,
        box: params.box,
        repo: { giteaRepoName: row.giteaRepoName },
        deadline: params.deadline,
        noun: '团队',
        // 已软删的库 + 已归档的 Gitea 仓库 → 按已停止处理，否则团队永久删不掉（见 repoDeleted）。
        repoDeleted: row.deletedAt !== null,
      }),
    )
  }
}
