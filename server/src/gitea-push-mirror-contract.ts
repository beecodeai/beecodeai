import type { AuditActor } from './audit.js'
import { GiteaOrgError, type GiteaOrgErrorCode } from './gitea-org.js'
import {
  GITEA_REPO_MESSAGES,
  type GiteaCallContext,
  GiteaRepoError,
  type GiteaRepoErrorCode,
  toGiteaRepoError,
} from './gitea-repo.js'
import { RpcError } from './rpc.js'

/**
 * 内置 Gitea 仓库的代码同步（Gitea push mirror，多镜像）。
 *
 * 合同（设计 v8，改这里先改提案）：
 * - 镜像配置唯一真源是 Gitea：本模块不落库、不缓存地址 / interval / last_error。
 *   username/token 只在添加入参里过一手，绝不回显、不写日志、不进审计。
 * - 只做列表 / 添加 / 删除 / 同步全部；Gitea 没有单条同步和编辑接口。
 * - 添加固定 interval="2h"、sync_on_commit=true（Gitea 默认 8h，必须显式传）。
 * - 同步是后台任务：不短超时中断；超时 = max(310s, mirror 数×300s+60s)；
 *   200/422 都重新拉列表按每条 last_error/last_update 展示，422 不当整体失败。
 * - 进程内按 repo 去重；跑着再点 / 同步中添加目标 → syncPending，当前结束后再跑一次。
 * - Server 重启后内存状态消失：不保留假 syncing，也不伪造成功（结果未知，允许重触发）。
 * - 删除代码库 / 团队前停全部 mirror，任一失败 fail-closed（见 stopPushMirrors*）。
 */

export const REPO_PATH = (ctx: GiteaCallContext, repoName: string) =>
  `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}`

export const MIRRORS_PATH = (ctx: GiteaCallContext, repoName: string) =>
  `${REPO_PATH(ctx, repoName)}/push_mirrors`

export const SYNC_PATH = (ctx: GiteaCallContext, repoName: string) =>
  `${REPO_PATH(ctx, repoName)}/push_mirrors-sync`

/**
 * 普通 list / add / delete 的单次 RPC 预算（合同 30s）。
 * 取 25s 是给 PG 事务留余量：add/delete 在事务内调 Gitea，而连接池的
 * idle_in_transaction_session_timeout 是 30s，卡满会把事务踢掉。
 */
export const GITEA_PUSH_MIRROR_BUDGET_MS = 25_000

/** 单条 mirror 的 git 超时（Gitea git.timeout.mirror 默认 300s）+ 富余。 */
export const MIRROR_SYNC_TIMEOUT_MS = 300_000
export const MIRROR_SYNC_BASE_TIMEOUT_MS = 310_000
export const ERROR_DETAIL_MAX_LENGTH = 4_000
export const TRUNCATED_SUFFIX = '…（原始错误过长，已截断）'

export type GiteaPushMirrorErrorCode =
  | 'gitea_push_mirror_url_invalid'
  | 'gitea_push_mirror_scheme_unsupported'
  | 'gitea_push_mirror_url_has_credentials'
  | 'gitea_push_mirror_target_blocked'
  | 'gitea_push_mirror_target_invalid'
  | 'gitea_push_mirror_create_failed'
  | 'gitea_push_mirror_delete_failed'
  | 'gitea_push_mirror_stop_failed'
  | 'gitea_push_mirror_not_configured'
  | 'gitea_push_mirror_repo_not_ready'
  | 'gitea_push_mirror_disabled'
  | 'gitea_push_mirror_repo_archived'
  | GiteaRepoErrorCode
  | GiteaOrgErrorCode

export class GiteaPushMirrorError extends Error {
  constructor(
    readonly code: GiteaPushMirrorErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = 'GiteaPushMirrorError'
  }
}

/** RPC 失败文案（与 RepoPushMirror.error 的 per-mirror 小写码是两套，不混用）。 */
export const GITEA_PUSH_MIRROR_MESSAGES = {
  urlInvalid: '地址格式不正确，请填写完整仓库地址。',
  schemeUnsupported: '只支持 HTTP(S) 地址。',
  urlHasCredentials: '请把用户名/令牌填到下面，不要放在地址里。',
  targetBlocked: '目标地址被服务器网络策略拒绝；内网 Git 请联系管理员。',
  targetInvalid: '目标地址无效或被 Gitea 拒绝。',
  createFailed: '添加代码同步失败，请检查目标和令牌。',
  deleteFailed: '删除失败，该同步可能仍在推送，请重试。',
  notConfigured: '尚未添加代码同步。',
  repoNotReady: '内置 Gitea 仓库尚未创建完成，请稍后重试。',
  disabled: 'Gitea 未启用镜像功能，请联系管理员。',
  repoArchived: 'Gitea 仓库已归档，请先在 Gitea 取消归档。',
} as const

/** Gitea push mirror 原始读取结果。 */
export type GiteaPushMirror = {
  remoteName: string
  remoteAddress: string
  intervalSeconds: number
  syncOnCommit: boolean
  /** epoch ms；0 = 从未同步 / Gitea 零值时间。 */
  lastUpdate: number
  lastError: string | null
}

export type RepoPushMirrorStatus = 'pending' | 'ok' | 'failed'

export type RepoPushMirror = {
  remoteName: string
  url: string
  intervalSeconds: number
  syncOnCommit: boolean
  status: RepoPushMirrorStatus
  lastAttemptAt: number | null
  error: { code: string; message: string; detail: string | null } | null
}

export type RepoPushMirrorView = {
  repoMissing: boolean
  archived: boolean
  syncing: boolean
  syncPending: boolean
  mirrors: RepoPushMirror[]
}

export type PushMirrorAuditContext = {
  actor: AuditActor
  sourceIp: string | null
  requestId: string
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function repoMissing(detail?: string): GiteaPushMirrorError {
  return new GiteaPushMirrorError('gitea_repo_missing', 'Gitea 仓库不存在，可能已被删除。', detail)
}

export function disabled(detail?: string): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_disabled',
    GITEA_PUSH_MIRROR_MESSAGES.disabled,
    detail,
  )
}

export function archived(): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_repo_archived',
    GITEA_PUSH_MIRROR_MESSAGES.repoArchived,
  )
}

export function repoNotReady(): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_repo_not_ready',
    GITEA_PUSH_MIRROR_MESSAGES.repoNotReady,
  )
}

export function notConfigured(): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_not_configured',
    GITEA_PUSH_MIRROR_MESSAGES.notConfigured,
  )
}

export function serviceTokenInvalid(detail?: string): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_service_token_invalid',
    GITEA_REPO_MESSAGES.serviceTokenInvalid,
    detail,
  )
}

export function toGiteaPushMirrorError(error: unknown): GiteaPushMirrorError {
  if (error instanceof GiteaPushMirrorError) return error
  if (error instanceof GiteaRepoError)
    return new GiteaPushMirrorError(error.code, error.message, error.detail)
  if (error instanceof GiteaOrgError)
    return new GiteaPushMirrorError(error.code, error.message, error.detail)
  const repoError = toGiteaRepoError(error)
  return new GiteaPushMirrorError(repoError.code, repoError.message, repoError.detail)
}

export function pushMirrorRpcError(error: unknown): RpcError {
  const mapped = toGiteaPushMirrorError(error)
  return new RpcError(mapped.code, mapped.message)
}
