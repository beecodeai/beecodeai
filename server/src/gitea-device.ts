/**
 * Gitea 设备凭据管理 API 客户端。
 *
 * 只用服务令牌（admin，建议 all scope）代建设备 owner 的 token：
 *   GET    /api/v1/admin/users?login_name=<sub>&limit=50  找 login_name=users.id 的 Gitea 用户
 *   GET    /api/v1/users/{username}/tokens                列 token（翻页）
 *   DELETE /api/v1/users/{username}/tokens/{id}           删同名旧 token
 *   POST   /api/v1/users/{username}/tokens                建 token（明文在响应 sha1 字段）
 *
 * token 管理端点只认 Basic（用户名任意，password 位放服务令牌）；401/403 一律归服务令牌问题。
 * 错误码与「连接测试」共用 gitea_unreachable / gitea_service_token_invalid；本模块新增
 * gitea_user_not_found / gitea_token_create_failed / gitea_token_revoke_failed。
 */

const GITEA_REQUEST_TIMEOUT_MS = 5_000
const TOKEN_PAGE_LIMIT = 50
const TOKEN_MAX_PAGES = 20

/** Gitea 令牌名（Server 侧幂等键，按设备区分）。 */
export const GITEA_DEVICE_TOKEN_PREFIX = 'beecodeai-'
export const giteaDeviceTokenName = (computerId: number): string =>
  GITEA_DEVICE_TOKEN_PREFIX + computerId

/**
 * 设备 token scope：全部（all）。token 的能力边界就是设备 owner 在 Gitea 的权限：
 * 不另设窄 scope（窄了会在正常协作上卡住，如读 labels、评论 PR、管标签），
 * 也不会超过本人权限——用户无权的仓库/组织仍按 403 处理。
 */
export const GITEA_DEVICE_TOKEN_SCOPES = ['all'] as const

export type GiteaDeviceErrorCode =
  | 'gitea_unreachable'
  | 'gitea_service_token_invalid'
  | 'gitea_user_not_found'
  | 'gitea_user_update_failed'
  | 'gitea_user_last_admin'
  | 'gitea_token_create_failed'
  | 'gitea_token_revoke_failed'

export class GiteaDeviceError extends Error {
  constructor(
    readonly code: GiteaDeviceErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'GiteaDeviceError'
  }
}

export const GITEA_DEVICE_MESSAGES = {
  unreachable: '连接 Gitea 失败，请检查地址与网络',
  serviceTokenInvalid: '服务令牌权限不足，需要管理员令牌',
  userNotFound: '请让电脑所有者先在「我的 → 内置 Gitea」登录一次，建立 Gitea 账号',
  multipleUsers: '找到多个匹配的 Gitea 用户，无法确定设备身份',
  tokenCreateFailed: '配置 Gitea 身份失败：Gitea 令牌创建失败',
  tokenRevokeFailed: '撤销 Gitea 令牌失败',
} as const

export type GiteaDeviceStage = 'configure' | 'clear'

interface GiteaDeviceOptions {
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** token 管理端点的 Basic 认证：用户名任意，password 位放服务令牌（Gitea 只校验 password 位）。 */
function basicHeader(serviceToken: string): string {
  return `Basic ${Buffer.from(`beecodeai:${serviceToken}`).toString('base64')}`
}

async function giteaFetch(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  try {
    return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch {
    throw new GiteaDeviceError('gitea_unreachable', GITEA_DEVICE_MESSAGES.unreachable)
  }
}

/** token 端点非 2xx 的归口：401/403 是服务令牌问题，其余按阶段归创建/撤销失败。 */
function tokenEndpointFailure(response: Response, stage: GiteaDeviceStage): never {
  if (response.status === 401 || response.status === 403)
    throw new GiteaDeviceError(
      'gitea_service_token_invalid',
      GITEA_DEVICE_MESSAGES.serviceTokenInvalid,
    )
  if (stage === 'clear')
    throw new GiteaDeviceError('gitea_token_revoke_failed', GITEA_DEVICE_MESSAGES.tokenRevokeFailed)
  throw new GiteaDeviceError('gitea_token_create_failed', GITEA_DEVICE_MESSAGES.tokenCreateFailed)
}

/**
 * 按 login_name=<sub> 找 Gitea 用户，取 source_id != 0 的唯一匹配。
 * 找不到返回 null（由调用方决定文案/是否报错）；多个匹配抛错。
 */
export type GiteaUserRecord = {
  username: string
  loginName: string
  active: boolean
  isAdmin: boolean
}

export async function findGiteaUser(
  baseUrl: string,
  serviceToken: string,
  sub: string,
  options: GiteaDeviceOptions & { stage?: GiteaDeviceStage } = {},
): Promise<GiteaUserRecord | null> {
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await giteaFetch(
    fetchImpl,
    `${baseUrl}/api/v1/admin/users?login_name=${encodeURIComponent(sub)}&limit=50`,
    {
      method: 'GET',
      headers: { authorization: `token ${serviceToken}`, accept: 'application/json' },
    },
    options.timeoutMs ?? GITEA_REQUEST_TIMEOUT_MS,
  )
  if (response.status === 401 || response.status === 403)
    throw new GiteaDeviceError(
      'gitea_service_token_invalid',
      GITEA_DEVICE_MESSAGES.serviceTokenInvalid,
    )
  if (!response.ok)
    throw new GiteaDeviceError('gitea_unreachable', GITEA_DEVICE_MESSAGES.unreachable)
  const json: unknown = await response.json().catch(() => null)
  if (!Array.isArray(json))
    throw new GiteaDeviceError('gitea_unreachable', GITEA_DEVICE_MESSAGES.unreachable)
  const matches = json.filter(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) &&
      entry.source_id !== 0 &&
      typeof entry.login === 'string' &&
      entry.login.length > 0,
  )
  if (matches.length === 0) return null
  if (matches.length > 1)
    throw new GiteaDeviceError(
      options.stage === 'clear' ? 'gitea_token_revoke_failed' : 'gitea_token_create_failed',
      GITEA_DEVICE_MESSAGES.multipleUsers,
    )
  const match = matches[0] as Record<string, unknown>
  return {
    username: String(match.login),
    loginName: typeof match.login_name === 'string' ? match.login_name : '',
    active: match.active !== false,
    isAdmin: match.is_admin === true,
  }
}

/**
 * PATCH 用户 active / admin / login_name。login_name 必须传当前值，不能传 username：
 * Gitea 的 login_name 是 OIDC 映射值，写成用户名后 findGiteaUser 就再也找不到。
 */
export async function updateGiteaUser(
  baseUrl: string,
  serviceToken: string,
  username: string,
  body: { active: boolean; admin: boolean; loginName: string },
  options: GiteaDeviceOptions = {},
): Promise<GiteaUserRecord> {
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await giteaFetch(
    fetchImpl,
    `${baseUrl}/api/v1/admin/users/${encodeURIComponent(username)}`,
    {
      method: 'PATCH',
      headers: {
        authorization: `token ${serviceToken}`,
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        active: body.active,
        admin: body.admin,
        login_name: body.loginName,
      }),
    },
    options.timeoutMs ?? GITEA_REQUEST_TIMEOUT_MS,
  )
  if (response.status === 404)
    throw new GiteaDeviceError('gitea_user_not_found', 'Gitea 用户已不存在')
  if (response.status === 401 || response.status === 403)
    throw new GiteaDeviceError(
      'gitea_service_token_invalid',
      GITEA_DEVICE_MESSAGES.serviceTokenInvalid,
    )
  if (response.status === 400) {
    if (!body.admin) throw new GiteaDeviceError('gitea_user_last_admin', 'Gitea 拒绝了管理员降级')
    throw new GiteaDeviceError('gitea_user_update_failed', '更新 Gitea 用户失败')
  }
  if (!response.ok) throw new GiteaDeviceError('gitea_user_update_failed', '更新 Gitea 用户失败')
  const json: unknown = await response.json().catch(() => null)
  if (!isRecord(json) || typeof json.login !== 'string')
    throw new GiteaDeviceError('gitea_user_update_failed', '更新 Gitea 用户响应格式不符合预期')
  return {
    username: json.login,
    loginName: typeof json.login_name === 'string' ? json.login_name : '',
    active: json.active !== false,
    isAdmin: json.is_admin === true,
  }
}

/** 列某个 Gitea 用户的 token（翻页到取完）。404：configure → token_create_failed；clear 由调用方按幂等处理。 */
export type GiteaTokenList = Array<{ id: number; name: string }> & { truncated: boolean }

export async function listGiteaTokens(
  baseUrl: string,
  serviceToken: string,
  username: string,
  options: GiteaDeviceOptions & { stage: GiteaDeviceStage },
): Promise<GiteaTokenList> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? GITEA_REQUEST_TIMEOUT_MS
  const all: Array<{ id: number; name: string }> = []
  let truncated = false
  for (let page = 1; page <= TOKEN_MAX_PAGES; page += 1) {
    const response = await giteaFetch(
      fetchImpl,
      baseUrl +
        '/api/v1/users/' +
        encodeURIComponent(username) +
        '/tokens?page=' +
        page +
        '&limit=' +
        TOKEN_PAGE_LIMIT,
      {
        method: 'GET',
        headers: { authorization: basicHeader(serviceToken), accept: 'application/json' },
      },
      timeoutMs,
    )
    if (response.status === 404) {
      // configure 期望用户存在，404 = 用户已被删 → 建 token 失败；clear 交给调用方按幂等处理。
      if (options.stage === 'clear')
        throw new GiteaDeviceError('gitea_user_not_found', GITEA_DEVICE_MESSAGES.userNotFound)
      throw new GiteaDeviceError(
        'gitea_token_create_failed',
        GITEA_DEVICE_MESSAGES.tokenCreateFailed,
      )
    }
    if (!response.ok) tokenEndpointFailure(response, options.stage)
    const json: unknown = await response.json().catch(() => null)
    if (!Array.isArray(json)) tokenEndpointFailure(response, options.stage)
    const pageItems = json.filter(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) && typeof entry.id === 'number' && typeof entry.name === 'string',
    )
    all.push(...pageItems.map((entry) => ({ id: Number(entry.id), name: String(entry.name) })))
    if (json.length < TOKEN_PAGE_LIMIT) break
    if (page === TOKEN_MAX_PAGES) truncated = true
  }
  // 非枚举属性：旧调用方仍按数组用，撤权侧能读到「是否还有没翻到的页」。
  Object.defineProperty(all, 'truncated', { value: truncated, enumerable: false })
  return all as GiteaTokenList
}

/** 删 token：404（已不存在）返回 false，成功返回 true。 */
export async function deleteGiteaToken(
  baseUrl: string,
  serviceToken: string,
  username: string,
  tokenId: number,
  options: GiteaDeviceOptions & { stage: GiteaDeviceStage },
): Promise<boolean> {
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await giteaFetch(
    fetchImpl,
    `${baseUrl}/api/v1/users/${encodeURIComponent(username)}/tokens/${tokenId}`,
    {
      method: 'DELETE',
      headers: { authorization: basicHeader(serviceToken), accept: 'application/json' },
    },
    options.timeoutMs ?? GITEA_REQUEST_TIMEOUT_MS,
  )
  if (response.status === 404) return false
  if (!response.ok) tokenEndpointFailure(response, options.stage)
  return true
}

/** 建 token：明文取响应 JSON 的 sha1 字段（Gitea v1.27.3）。 */
export async function createGiteaToken(
  baseUrl: string,
  serviceToken: string,
  username: string,
  name: string,
  scopes: readonly string[],
  options: GiteaDeviceOptions = {},
): Promise<{ token: string }> {
  const fetchImpl = options.fetchImpl ?? fetch
  const response = await giteaFetch(
    fetchImpl,
    `${baseUrl}/api/v1/users/${encodeURIComponent(username)}/tokens`,
    {
      method: 'POST',
      headers: {
        authorization: basicHeader(serviceToken),
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name, scopes: [...scopes] }),
    },
    options.timeoutMs ?? GITEA_REQUEST_TIMEOUT_MS,
  )
  if (response.status === 401 || response.status === 403)
    throw new GiteaDeviceError(
      'gitea_service_token_invalid',
      GITEA_DEVICE_MESSAGES.serviceTokenInvalid,
    )
  if (!response.ok)
    throw new GiteaDeviceError('gitea_token_create_failed', GITEA_DEVICE_MESSAGES.tokenCreateFailed)
  const json: unknown = await response.json().catch(() => null)
  const token = isRecord(json) && typeof json.sha1 === 'string' ? json.sha1 : ''
  if (token.length === 0)
    throw new GiteaDeviceError('gitea_token_create_failed', GITEA_DEVICE_MESSAGES.tokenCreateFailed)
  return { token }
}
