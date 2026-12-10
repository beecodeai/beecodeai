import {
  ERROR_DETAIL_MAX_LENGTH,
  GITEA_PUSH_MIRROR_MESSAGES,
  type GiteaPushMirror,
  isRecord,
  MIRROR_SYNC_BASE_TIMEOUT_MS,
  MIRROR_SYNC_TIMEOUT_MS,
  type RepoPushMirror,
  type RepoPushMirrorStatus,
  TRUNCATED_SUFFIX,
} from './gitea-push-mirror-contract.js'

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
