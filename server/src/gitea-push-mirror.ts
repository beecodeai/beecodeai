import { and, eq, isNotNull } from 'drizzle-orm'
import { type AuditActor, type AuditFields, recordAuditStandalone } from './audit.js'
import type { ServerOrm } from './db/database.js'
import { repos, teams } from './db/schema.js'
import { normalizeGiteaBaseUrl, readGiteaOrgConfig, validateGiteaBaseUrl } from './gitea-config.js'
import {
  GiteaOrgError,
  type GiteaOrgErrorCode,
  giteaOrgErrorFor,
  mapGiteaOrgProbe,
} from './gitea-org.js'
import {
  GITEA_REPO_MESSAGES,
  type GiteaCallContext,
  GiteaRepoError,
  type GiteaRepoErrorCode,
  getRepoByName,
  remainingMs,
  requestRaw,
  toGiteaRepoError,
} from './gitea-repo.js'
import { RpcError } from './rpc.js'
import type { SecretBox } from './secret-box.js'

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

const REPO_PATH = (ctx: GiteaCallContext, repoName: string) =>
  `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}`

const MIRRORS_PATH = (ctx: GiteaCallContext, repoName: string) =>
  `${REPO_PATH(ctx, repoName)}/push_mirrors`

const SYNC_PATH = (ctx: GiteaCallContext, repoName: string) =>
  `${REPO_PATH(ctx, repoName)}/push_mirrors-sync`

/**
 * 普通 list / add / delete 的单次 RPC 预算（合同 30s）。
 * 取 25s 是给 PG 事务留余量：add/delete 在事务内调 Gitea，而连接池的
 * idle_in_transaction_session_timeout 是 30s，卡满会把事务踢掉。
 */
export const GITEA_PUSH_MIRROR_BUDGET_MS = 25_000

/** 单条 mirror 的 git 超时（Gitea git.timeout.mirror 默认 300s）+ 富余。 */
const MIRROR_SYNC_TIMEOUT_MS = 300_000
const MIRROR_SYNC_BASE_TIMEOUT_MS = 310_000
const ERROR_DETAIL_MAX_LENGTH = 4_000
const TRUNCATED_SUFFIX = '…（原始错误过长，已截断）'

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

type RepoRow = typeof repos.$inferSelect

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Go duration（"2h0m0s" / "10m0s" / "0"）→ 秒；无法识别按 0（未配置）。 */
export function parseGiteaDurationSeconds(value: unknown): number {
  if (typeof value !== 'string') return 0
  const text = value.trim()
  if (text === '' || text === '0') return 0
  const unitSeconds: Record<string, number> = {
    h: 3_600,
    m: 60,
    s: 1,
    ms: 0.001,
    us: 0.000001,
    µs: 0.000001,
    ns: 0.000000001,
  }
  const pattern = /(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/g
  let total = 0
  let consumed = ''
  let match: RegExpExecArray | null = pattern.exec(text)
  while (match !== null) {
    consumed += match[0]
    const amount = Number(match[1])
    const unit = match[2] ?? ''
    if (!Number.isFinite(amount) || unit === '') return 0
    total += amount * (unitSeconds[unit] ?? 0)
    match = pattern.exec(text)
  }
  if (consumed !== text) return 0
  return Math.round(total)
}

function parseTimeMs(value: unknown): number {
  if (typeof value !== 'string' || value.trim() === '') return 0
  const ms = Date.parse(value)
  // Gitea 未同步时返回零值时间（0001-01-01），解析出来是负数，按 0 处理。
  return Number.isFinite(ms) && ms > 0 ? ms : 0
}

export function toGiteaPushMirror(body: unknown): GiteaPushMirror | null {
  if (!isRecord(body)) return null
  const remoteName = typeof body.remote_name === 'string' ? body.remote_name : ''
  if (remoteName === '') return null
  const lastError = typeof body.last_error === 'string' ? body.last_error.trim() : ''
  return {
    remoteName,
    remoteAddress: typeof body.remote_address === 'string' ? body.remote_address : '',
    intervalSeconds: parseGiteaDurationSeconds(body.interval),
    syncOnCommit: body.sync_on_commit === true,
    lastUpdate: parseTimeMs(body.last_update),
    lastError: lastError === '' ? null : lastError,
  }
}

export const PUSH_MIRROR_ERROR_MESSAGES = {
  auth: '目标仓库认证失败：访问令牌无效或没有写权限。',
  unreachable: '无法连接目标仓库：请检查地址、网络和目标仓库是否存在。',
  targetMissing: '目标仓库不存在或当前令牌无权访问。请先在目标平台创建空仓库。',
  targetHasPr:
    '目标仓库里有合并请求或其它内容，无法完整同步；代码分支和标签可能已更新。请换一个干净的专用仓。',
  targetRejected: '目标仓库拒绝了强制推送（可能有分支保护或额外规则）。',
  targetBlocked: '目标地址被服务器网络策略拒绝。若是内网 Git 地址，请联系管理员。',
  failed: '代码同步失败，请检查目标仓库和访问令牌后重试。',
} as const

export type PushMirrorRunErrorCode =
  | 'push_mirror_auth_failed'
  | 'push_mirror_unreachable'
  | 'push_mirror_target_missing'
  | 'push_mirror_target_has_pr'
  | 'push_mirror_target_rejected'
  | 'push_mirror_target_blocked'
  | 'push_mirror_failed'

function truncateDetail(detail: string): string {
  if (detail.length <= ERROR_DETAIL_MAX_LENGTH) return detail
  return detail.slice(0, ERROR_DETAIL_MAX_LENGTH - TRUNCATED_SUFFIX.length) + TRUNCATED_SUFFIX
}

/**
 * 单条 last_error → 稳定 code + 中文文案（UI 不解析原始错误）。
 * 顺序固定：认证 → 不可达 → 目标不存在 → 有 PR → 其它拒绝 → 网络策略 → 兜底。
 */
export function mapPushMirrorError(
  lastError: string | null,
): { code: PushMirrorRunErrorCode; message: string; detail: string } | null {
  if (lastError === null || lastError.trim() === '') return null
  const raw = lastError.trim()
  const detail = truncateDetail(raw)
  if (/Failed to authenticate|Authentication failed/i.test(raw))
    return {
      code: 'push_mirror_auth_failed',
      message: PUSH_MIRROR_ERROR_MESSAGES.auth,
      detail,
    }
  if (/Could not connect|Failed to connect|Could not resolve host|Connection timed out/i.test(raw))
    return {
      code: 'push_mirror_unreachable',
      message: PUSH_MIRROR_ERROR_MESSAGES.unreachable,
      detail,
    }
  if (/returned error: 404|Push to create is not enabled/i.test(raw))
    return {
      code: 'push_mirror_target_missing',
      message: PUSH_MIRROR_ERROR_MESSAGES.targetMissing,
      detail,
    }
  if (/refs\/pull/i.test(raw) && /hook declined/i.test(raw))
    return {
      code: 'push_mirror_target_has_pr',
      message: PUSH_MIRROR_ERROR_MESSAGES.targetHasPr,
      detail,
    }
  if (/hook declined|protected branch/i.test(raw))
    return {
      code: 'push_mirror_target_rejected',
      message: PUSH_MIRROR_ERROR_MESSAGES.targetRejected,
      detail,
    }
  if (/permission denied/i.test(raw))
    return {
      code: 'push_mirror_target_blocked',
      message: PUSH_MIRROR_ERROR_MESSAGES.targetBlocked,
      detail,
    }
  return { code: 'push_mirror_failed', message: PUSH_MIRROR_ERROR_MESSAGES.failed, detail }
}

/** failed 先于 pending：有 last_error 就是失败，不看 last_update。 */
export function pushMirrorStatus(mirror: GiteaPushMirror): RepoPushMirrorStatus {
  if (mirror.lastError !== null) return 'failed'
  if (mirror.lastUpdate === 0) return 'pending'
  return 'ok'
}

export function toRepoPushMirror(mirror: GiteaPushMirror): RepoPushMirror {
  return {
    remoteName: mirror.remoteName,
    url: mirror.remoteAddress,
    intervalSeconds: mirror.intervalSeconds,
    syncOnCommit: mirror.syncOnCommit,
    status: pushMirrorStatus(mirror),
    lastAttemptAt: mirror.lastUpdate === 0 ? null : mirror.lastUpdate,
    error: mapPushMirrorError(mirror.lastError),
  }
}

export type PushMirrorUrlError = {
  code:
    | 'gitea_push_mirror_url_invalid'
    | 'gitea_push_mirror_scheme_unsupported'
    | 'gitea_push_mirror_url_has_credentials'
  message: string
}

/**
 * 目标地址校验：只接受 http/https + host + path，不能带 user:pass / query / hash。
 * 不探测目标是否存在、是否私有；内网目标由 Gitea 的 ALLOW_LOCALNETWORKS 统一判断。
 */
export function validatePushMirrorUrl(
  raw: string,
): { url: string } | { error: PushMirrorUrlError } {
  const value = raw.trim()
  if (value === '')
    return {
      error: {
        code: 'gitea_push_mirror_url_invalid',
        message: GITEA_PUSH_MIRROR_MESSAGES.urlInvalid,
      },
    }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return {
      error: {
        code: 'gitea_push_mirror_url_invalid',
        message: GITEA_PUSH_MIRROR_MESSAGES.urlInvalid,
      },
    }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return {
      error: {
        code: 'gitea_push_mirror_scheme_unsupported',
        message: GITEA_PUSH_MIRROR_MESSAGES.schemeUnsupported,
      },
    }
  if (url.username !== '' || url.password !== '')
    return {
      error: {
        code: 'gitea_push_mirror_url_has_credentials',
        message: GITEA_PUSH_MIRROR_MESSAGES.urlHasCredentials,
      },
    }
  if (url.search !== '' || url.hash !== '')
    return {
      error: {
        code: 'gitea_push_mirror_url_invalid',
        message: GITEA_PUSH_MIRROR_MESSAGES.urlInvalid,
      },
    }
  if (url.hostname === '' || url.pathname === '' || url.pathname === '/')
    return {
      error: {
        code: 'gitea_push_mirror_url_invalid',
        message: GITEA_PUSH_MIRROR_MESSAGES.urlInvalid,
      },
    }
  return { url: value }
}

export function pushMirrorSyncTimeoutMs(mirrorCount: number): number {
  const count = Number.isFinite(mirrorCount) && mirrorCount > 0 ? Math.floor(mirrorCount) : 0
  return Math.max(MIRROR_SYNC_BASE_TIMEOUT_MS, count * MIRROR_SYNC_TIMEOUT_MS + 60_000)
}

async function responseMessage(response: Response): Promise<string> {
  try {
    const text = await response.text()
    try {
      const parsed: unknown = JSON.parse(text)
      if (isRecord(parsed) && typeof parsed.message === 'string') return parsed.message
    } catch {
      // 非 JSON：原样取一小段，只用于识别 disabled / permission denied。
    }
    return text.slice(0, 500)
  } catch {
    return ''
  }
}

async function jsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function repoMissing(detail?: string): GiteaPushMirrorError {
  return new GiteaPushMirrorError('gitea_repo_missing', 'Gitea 仓库不存在，可能已被删除。', detail)
}

function disabled(detail?: string): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_disabled',
    GITEA_PUSH_MIRROR_MESSAGES.disabled,
    detail,
  )
}

function archived(): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_repo_archived',
    GITEA_PUSH_MIRROR_MESSAGES.repoArchived,
  )
}

function repoNotReady(): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_repo_not_ready',
    GITEA_PUSH_MIRROR_MESSAGES.repoNotReady,
  )
}

function serviceTokenInvalid(detail?: string): GiteaPushMirrorError {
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

async function createCallContext(
  orm: ServerOrm,
  box: SecretBox,
  deadline: number,
): Promise<GiteaCallContext> {
  const config = await readGiteaOrgConfig(orm, box)
  if (config.missing.length > 0) {
    const orgError = giteaOrgErrorFor(mapGiteaOrgProbe(config, { kind: 'config-missing' }))
    throw new GiteaPushMirrorError(orgError.code, orgError.message, orgError.detail)
  }
  const issue = validateGiteaBaseUrl(config.giteaUrl)
  if (issue) {
    const orgError = giteaOrgErrorFor(
      mapGiteaOrgProbe(config, { kind: 'invalid-url', message: issue }),
    )
    throw new GiteaPushMirrorError(orgError.code, orgError.message, orgError.detail)
  }
  return {
    baseUrl: normalizeGiteaBaseUrl(config.giteaUrl),
    token: config.serviceToken,
    org: config.orgName,
    deadline,
    fetchImpl: fetch,
  }
}

export async function listGiteaPushMirrors(
  ctx: GiteaCallContext,
  repoName: string,
): Promise<GiteaPushMirror[]> {
  const path = MIRRORS_PATH(ctx, repoName)
  const response = await requestRaw(ctx, path)
  if (response.status === 404) throw repoMissing(`GET ${path} 返回 404`)
  if (response.status === 401 || response.status === 403)
    throw serviceTokenInvalid(`GET ${path} 返回 HTTP ${response.status}`)
  if (!response.ok)
    throw new GiteaPushMirrorError(
      'gitea_unreachable',
      GITEA_REPO_MESSAGES.unreachable,
      `GET ${path} 返回 HTTP ${response.status}`,
    )
  const body = await jsonBody(response)
  if (!Array.isArray(body))
    throw new GiteaPushMirrorError(
      'gitea_unreachable',
      GITEA_REPO_MESSAGES.unreachable,
      'push_mirrors 响应格式不符合预期',
    )
  return body.map(toGiteaPushMirror).filter((mirror): mirror is GiteaPushMirror => mirror !== null)
}

/**
 * 已确认仓库存在后再读 mirror 列表：此时 404 只可能是镜像功能被关掉（路由未注册），
 * 不能当成仓库不存在。删除代码库/团队时这样才能 fail-closed。
 */
async function listMirrorsOrDisabled(
  ctx: GiteaCallContext,
  repoName: string,
): Promise<GiteaPushMirror[]> {
  try {
    return await listGiteaPushMirrors(ctx, repoName)
  } catch (error) {
    const mapped = toGiteaPushMirrorError(error)
    if (mapped.code === 'gitea_repo_missing') throw disabled(mapped.detail)
    throw mapped
  }
}

/** 添加一条：固定 interval="2h"、sync_on_commit=true；返回 Gitea 给的 remote_name。 */
export async function createGiteaPushMirror(
  ctx: GiteaCallContext,
  repoName: string,
  input: { url: string; username: string; token: string },
): Promise<GiteaPushMirror | null> {
  const path = MIRRORS_PATH(ctx, repoName)
  const response = await requestRaw(ctx, path, {
    method: 'POST',
    body: JSON.stringify({
      remote_address: input.url,
      remote_username: input.username,
      remote_password: input.token,
      interval: '2h',
      sync_on_commit: true,
    }),
  })
  if (response.status === 401 || response.status === 403) {
    const message = await responseMessage(response)
    if (/permission denied/i.test(message))
      throw new GiteaPushMirrorError(
        'gitea_push_mirror_target_blocked',
        GITEA_PUSH_MIRROR_MESSAGES.targetBlocked,
        message,
      )
    throw serviceTokenInvalid(`POST ${path} 返回 HTTP ${response.status}`)
  }
  if (response.status === 404) throw repoMissing(`POST ${path} 返回 404`)
  if (response.status === 400 || response.status === 422) {
    const message = await responseMessage(response)
    if (/mirror feature is disabled/i.test(message)) throw disabled(message)
    throw new GiteaPushMirrorError(
      'gitea_push_mirror_target_invalid',
      GITEA_PUSH_MIRROR_MESSAGES.targetInvalid,
      message === '' ? `POST ${path} 返回 HTTP ${response.status}` : message,
    )
  }
  if (response.status !== 200 && response.status !== 201)
    throw new GiteaPushMirrorError(
      'gitea_push_mirror_create_failed',
      GITEA_PUSH_MIRROR_MESSAGES.createFailed,
      `POST ${path} 返回 HTTP ${response.status}`,
    )
  return toGiteaPushMirror(await jsonBody(response))
}

/** 删除一条；404 视为已删（幂等）。 */
export async function deleteGiteaPushMirror(
  ctx: GiteaCallContext,
  repoName: string,
  remoteName: string,
): Promise<void> {
  const path = `${MIRRORS_PATH(ctx, repoName)}/${encodeURIComponent(remoteName)}`
  const response = await requestRaw(ctx, path, { method: 'DELETE' })
  if (response.status === 200 || response.status === 204 || response.status === 404) return
  if (response.status === 401 || response.status === 403)
    throw serviceTokenInvalid(`DELETE ${path} 返回 HTTP ${response.status}`)
  if (response.status === 400) {
    const message = await responseMessage(response)
    if (/mirror feature is disabled/i.test(message)) throw disabled(message)
  }
  throw new GiteaPushMirrorError(
    'gitea_push_mirror_delete_failed',
    GITEA_PUSH_MIRROR_MESSAGES.deleteFailed,
    `DELETE ${path} 返回 HTTP ${response.status}`,
  )
}

/**
 * 同步全部（Gitea 只有整仓接口）：长超时由调用方按 mirror 数算好。
 * 200 = 全部成功；422 = 至少一条失败（不是整体失败），都交给调用方重新拉列表。
 */
export async function syncAllGiteaPushMirrors(
  ctx: GiteaCallContext,
  repoName: string,
): Promise<'ok' | 'partial'> {
  const path = SYNC_PATH(ctx, repoName)
  const timeout = Math.max(1, remainingMs(ctx.deadline))
  const response = await requestRaw(ctx, path, { method: 'POST' }, timeout)
  if (response.status === 200 || response.status === 422) {
    // 只关心状态；读掉响应体，避免连接一直挂着。
    await response.text().catch(() => '')
    return response.status === 200 ? 'ok' : 'partial'
  }
  if (response.status === 404) throw repoMissing(`POST ${path} 返回 404`)
  if (response.status === 401 || response.status === 403)
    throw serviceTokenInvalid(`POST ${path} 返回 HTTP ${response.status}`)
  if (response.status === 400) {
    const message = await responseMessage(response)
    if (/mirror feature is disabled/i.test(message)) throw disabled(message)
  }
  throw new GiteaPushMirrorError(
    'gitea_unreachable',
    GITEA_REPO_MESSAGES.unreachable,
    `POST ${path} 返回 HTTP ${response.status}`,
  )
}

// ── 进程内同步去重（单实例；重启后内存状态清空 = 结果未知，不伪造成功） ──

type SyncState = { pending: boolean }

const syncStates = new Map<number, SyncState>()
const syncRuns = new Map<number, Promise<void>>()

function syncViewFlags(repoId: number): { syncing: boolean; syncPending: boolean } {
  const state = syncStates.get(repoId)
  return { syncing: state !== undefined, syncPending: state?.pending === true }
}

function buildView(
  repoId: number,
  repoMissingValue: boolean,
  archivedValue: boolean,
  mirrors: GiteaPushMirror[],
): RepoPushMirrorView {
  return {
    repoMissing: repoMissingValue,
    archived: archivedValue,
    ...syncViewFlags(repoId),
    mirrors: repoMissingValue ? [] : mirrors.map(toRepoPushMirror),
  }
}

async function runSyncOnce(repoId: number, orm: ServerOrm, box: SecretBox): Promise<void> {
  const [repo] = await orm
    .select({
      id: repos.id,
      repoType: repos.repoType,
      giteaRepoName: repos.giteaRepoName,
      deletedAt: repos.deletedAt,
    })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  if (
    !repo ||
    repo.deletedAt !== null ||
    repo.repoType !== 'builtin_gitea' ||
    repo.giteaRepoName === null
  )
    return
  const repoName = String(repo.giteaRepoName)
  try {
    const listCtx = await createCallContext(orm, box, Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS)
    const mirrors = await listMirrorsOrDisabled(listCtx, repoName)
    if (mirrors.length === 0) return
    // 不短超时：Gitea 用请求上下文同步，客户端断开会让 git 子进程残留且状态不落库。
    const syncCtx = await createCallContext(
      orm,
      box,
      Date.now() + pushMirrorSyncTimeoutMs(mirrors.length),
    )
    const outcome = await syncAllGiteaPushMirrors(syncCtx, repoName)
    // 200/422 都重新拉列表：422 只代表至少一条失败，其它条可能已成功。
    const refreshCtx = await createCallContext(orm, box, Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS)
    const refreshed = await listGiteaPushMirrors(refreshCtx, repoName)
    console.info('[gitea] push mirror 同步结束', {
      repoId,
      outcome,
      mirrors: refreshed.length,
      failed: refreshed.filter((mirror) => mirror.lastError !== null).length,
    })
  } catch (error) {
    // 超时 / 重启 / Gitea 异常都属于「结果未知」：不落任何成功状态，UI 轮询 get 看真实结果。
    const mapped = toGiteaPushMirrorError(error)
    console.warn('[gitea] push mirror 后台同步失败', {
      repoId,
      code: mapped.code,
      detail: mapped.detail,
    })
  }
}

function runSyncLoop(repoId: number, state: SyncState, orm: ServerOrm, box: SecretBox): void {
  const run = (async () => {
    try {
      do {
        // 清 pending 再跑：跑的过程中再点同步 / 添加目标会重新置 true，结束后再跑一次。
        state.pending = false
        await runSyncOnce(repoId, orm, box)
      } while (state.pending)
    } finally {
      // 先清 state 再清 run，二者在同一 tick 内完成；期间不可能触发新的同步。
      if (syncStates.get(repoId) === state) {
        syncStates.delete(repoId)
        syncRuns.delete(repoId)
      }
    }
  })()
  syncRuns.set(repoId, run)
  // runSyncOnce 内部已 catch 并 warn，finally 只操作 Map：run 实际不会 reject，
  // 这里只让 void 掉的 promise 不产生 unhandledRejection。
  void run.catch(() => undefined)
}

function triggerSync(
  orm: ServerOrm,
  box: SecretBox,
  repoId: number,
): { started: boolean; queued: boolean } {
  const current = syncStates.get(repoId)
  if (current) {
    current.pending = true
    return { started: false, queued: true }
  }
  const state: SyncState = { pending: false }
  syncStates.set(repoId, state)
  runSyncLoop(repoId, state, orm, box)
  return { started: true, queued: false }
}

/** 测试 / 优雅退出用：等所有 repo 的后台同步真正跑完。 */
export async function awaitPushMirrorSyncs(): Promise<void> {
  while (syncRuns.size > 0) await Promise.allSettled([...syncRuns.values()])
}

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

function notConfigured(): GiteaPushMirrorError {
  return new GiteaPushMirrorError(
    'gitea_push_mirror_not_configured',
    GITEA_PUSH_MIRROR_MESSAGES.notConfigured,
  )
}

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
 * - 已归档 → 无法安全停止，fail-closed。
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
    if (found.archived) throw archived()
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
    .select({ giteaRepoName: repos.giteaRepoName })
    .from(repos)
    .where(
      and(
        eq(repos.teamId, params.teamId),
        eq(repos.repoType, 'builtin_gitea'),
        isNotNull(repos.giteaRepoName),
      ),
    )
  for (const row of rows) {
    await stopPushMirrorsForRepo({
      orm: params.orm,
      box: params.box,
      repo: { giteaRepoName: row.giteaRepoName },
      deadline: params.deadline,
      noun: '团队',
    })
  }
}
