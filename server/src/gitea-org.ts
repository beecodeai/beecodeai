import {
  type GiteaOrgConfigRead,
  normalizeGiteaBaseUrl,
  validateGiteaBaseUrl,
} from './gitea-config.js'

/**
 * Gitea 归属组织：检查（只读）与初始化（建 private 组织）。
 *
 * 合同（与提案 v3 一致，改这里先改提案）：
 * - 一次 RPC 只有一个 5s deadline，所有请求共享剩余预算；Gitea 停掉 / 地址挂起时 ≤5s 返回。
 * - 统一先 GET /user：401/403 = 令牌被拒；200 但形状不是 Gitea 用户（login 非空 + is_admin 是
 *   boolean）= 该地址不是 Gitea；200 且 is_admin !== true = 非管理员（绝不再发 POST）。
 * - 再 GET /orgs/{org}：200 = 存在；404 = 不存在；401 = 令牌被拒；403 = 缺组织权限。
 * - 错误码按端点分流：401 一律 gitea_service_token_invalid；403 在 /user 上也是
 *   gitea_service_token_invalid，在 /orgs 或 POST /orgs 上是 gitea_org_no_permission。
 * - ready 只表示「组织存在 + 令牌是站点管理员」，不声称组织写权限：Gitea 对管理员令牌也校验
 *   scope（实测 read:user+read:organization 能 GET、POST 403），没有无副作用的写探测手段。
 *   写权限在首次创建内置代码库时校验，失败给同一个 gitea_org_no_permission 文案。
 * - ensureOrg 的 POST 409/422 是「名字已被占用」或「并发初始化」：用剩余预算补查一次，
 *   200 就收敛为 ready（created:false），401/403 按上面的端点规则，404 才是 name_taken。
 */

const GITEA_ORG_TIMEOUT_MS = 5_000
const USER_PATH = '/api/v1/user'
const ORGS_PATH = '/api/v1/orgs'

export type GiteaOrgState =
  | 'not-configured'
  | 'config-invalid'
  | 'org-missing'
  | 'ready'
  | 'no-permission'
  | 'unreachable'

/** 面向用户的原因枚举：只决定主文案，不含 HTTP 状态 / required scope / 错误码。 */
export type GiteaOrgReason =
  | 'missing-config'
  | 'invalid-url'
  | 'unreachable'
  | 'not-gitea'
  | 'http-error'
  | 'token-rejected'
  | 'not-admin'
  | 'org-scope'

export type GiteaOrgStatus = {
  /** 部署配置里的组织名；未配置时 null。 */
  orgName: string | null
  state: GiteaOrgState
  /** ready / org-missing 为 null。 */
  reason: GiteaOrgReason | null
  /** 诊断用原始错误码；ready / org-missing 为 null。 */
  code: string | null
  /** 诊断用详情（可能含 HTTP 状态 / required scope），只进「查看详情」。 */
  detail: string | null
  /** 仅 missing-config 非空：缺哪些项（面向用户的 label）。 */
  missing: string[]
}

export type GiteaOrgErrorCode =
  | 'gitea_not_configured'
  | 'gitea_config_incomplete'
  | 'gitea_unreachable'
  | 'gitea_service_token_invalid'
  | 'gitea_org_no_permission'
  | 'gitea_org_name_taken'

export class GiteaOrgError extends Error {
  constructor(
    readonly code: GiteaOrgErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = 'GiteaOrgError'
  }
}

/** 检查结果（纯数据，mapGiteaOrgProbe 的唯一输入）。 */
export type GiteaOrgProbe =
  | { kind: 'config-missing' }
  | { kind: 'invalid-url'; message: string }
  | { kind: 'unreachable'; message: string }
  | { kind: 'not-gitea' }
  | { kind: 'http-error'; endpoint: 'user' | 'org'; status: number }
  | { kind: 'token-rejected'; endpoint: 'user' | 'org'; status: number }
  | { kind: 'not-admin' }
  | { kind: 'org-scope'; status: number }
  | { kind: 'org-exists' }
  | { kind: 'org-missing' }

export type GiteaOrgProbeOptions = {
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

const MESSAGES = {
  notConfigured: (missing: string[]) =>
    `内置 Git 还没有配置完成：缺少${missing.map((label) => `「${label}」`).join('')}。归属组织在部署配置中设置；地址与令牌在 Git 配置页填写保存。`,
  invalidUrl: (issue: string) => `Gitea 地址格式不正确：${issue}。请在上方 Git 配置中修正后保存。`,
  notConfiguredAction:
    '内置 Git 还没有配置完成，请先在部署配置与 Git 配置页补齐组织、地址与服务令牌。',
  unreachable: '连接 Gitea 失败，请检查 Gitea 地址与网络后重试。',
  notGitea: '该地址不是 Gitea 服务，请检查 Gitea 地址。',
  httpError: 'Gitea 返回异常响应，请检查 Gitea 地址与网络后重试。',
  tokenInvalid: '服务令牌无效或权限不足，请换成 Gitea 管理员令牌后保存。',
  notAdmin: '服务令牌不是 Gitea 管理员，请换成 Gitea 管理员令牌后保存。',
  orgScope:
    '服务令牌缺少组织读写权限，请换成有组织权限的管理员令牌，或给现有令牌补上组织权限（建议 all scope）。',
  nameTaken:
    '归属组织名不可用：可能已被个人用户或其它组织占用，或包含 Gitea 不支持的字符。请先在 Gitea 中处理，或改部署配置里的组织名后重跑 Server 安装。',
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function orgPath(orgName: string): string {
  return `${ORGS_PATH}/${encodeURIComponent(orgName)}`
}

function endpointPath(endpoint: 'user' | 'org', orgName: string): string {
  return endpoint === 'user' ? USER_PATH : orgPath(orgName)
}

function detailOf(probe: GiteaOrgProbe, orgName: string): string | null {
  switch (probe.kind) {
    case 'config-missing':
      return null
    case 'invalid-url':
      return probe.message
    case 'unreachable':
      return probe.message
    case 'not-gitea':
      return `${USER_PATH} 的响应不是 Gitea 用户信息`
    case 'http-error':
    case 'token-rejected':
      return `GET ${endpointPath(probe.endpoint, orgName)} 返回 HTTP ${probe.status}`
    case 'not-admin':
      return `${USER_PATH} 的 is_admin 不为 true`
    case 'org-scope':
      return `GET ${orgPath(orgName)} 返回 HTTP ${probe.status}（required read:organization）`
    case 'org-exists':
    case 'org-missing':
      return null
  }
}

/** 纯映射：检查结果 → 状态 + reason + 错误码 + 诊断详情。单测覆盖每一行。 */
export function mapGiteaOrgProbe(config: GiteaOrgConfigRead, probe: GiteaOrgProbe): GiteaOrgStatus {
  const orgName = config.orgName === '' ? null : config.orgName
  const detail = detailOf(probe, config.orgName)
  const base = { orgName, detail, missing: [] as string[] }
  switch (probe.kind) {
    case 'config-missing':
      return {
        ...base,
        state: 'not-configured',
        reason: 'missing-config',
        code: 'gitea_not_configured',
        detail:
          config.missing.length > 0
            ? `缺少${config.missing.map((label) => `「${label}」`).join('')}`
            : null,
        missing: config.missing,
      }
    case 'invalid-url':
      return {
        ...base,
        state: 'config-invalid',
        reason: 'invalid-url',
        code: 'gitea_config_incomplete',
      }
    case 'unreachable':
      return { ...base, state: 'unreachable', reason: 'unreachable', code: 'gitea_unreachable' }
    case 'not-gitea':
      return { ...base, state: 'unreachable', reason: 'not-gitea', code: 'gitea_unreachable' }
    case 'http-error':
      return { ...base, state: 'unreachable', reason: 'http-error', code: 'gitea_unreachable' }
    case 'token-rejected':
      return {
        ...base,
        state: 'no-permission',
        reason: 'token-rejected',
        code: 'gitea_service_token_invalid',
      }
    case 'not-admin':
      return {
        ...base,
        state: 'no-permission',
        reason: 'not-admin',
        code: 'gitea_service_token_invalid',
      }
    case 'org-scope':
      return {
        ...base,
        state: 'no-permission',
        reason: 'org-scope',
        code: 'gitea_org_no_permission',
      }
    case 'org-exists':
      return { ...base, state: 'ready', reason: null, code: null, detail: null }
    case 'org-missing':
      return { ...base, state: 'org-missing', reason: null, code: null, detail: null }
  }
}

function readyStatus(config: GiteaOrgConfigRead): GiteaOrgStatus {
  return {
    orgName: config.orgName,
    state: 'ready',
    reason: null,
    code: null,
    detail: null,
    missing: [],
  }
}

export function giteaOrgErrorFor(status: GiteaOrgStatus): GiteaOrgError {
  const detail = status.detail ?? undefined
  switch (status.reason) {
    case 'missing-config':
      return new GiteaOrgError(
        'gitea_not_configured',
        status.missing.length > 0
          ? MESSAGES.notConfigured(status.missing)
          : MESSAGES.notConfiguredAction,
        detail,
      )
    case 'invalid-url':
      return new GiteaOrgError(
        'gitea_config_incomplete',
        MESSAGES.invalidUrl(status.detail ?? '地址不合法'),
        detail,
      )
    case 'not-gitea':
      return new GiteaOrgError('gitea_unreachable', MESSAGES.notGitea, detail)
    case 'http-error':
      return new GiteaOrgError('gitea_unreachable', MESSAGES.httpError, detail)
    case 'unreachable':
      return new GiteaOrgError('gitea_unreachable', MESSAGES.unreachable, detail)
    case 'token-rejected':
      return new GiteaOrgError('gitea_service_token_invalid', MESSAGES.tokenInvalid, detail)
    case 'not-admin':
      return new GiteaOrgError('gitea_service_token_invalid', MESSAGES.notAdmin, detail)
    case 'org-scope':
      return new GiteaOrgError('gitea_org_no_permission', MESSAGES.orgScope, detail)
    default:
      // 调用方只在非 ready / org-missing 时进来；兜底按不可达处理，不静默成功。
      return new GiteaOrgError('gitea_unreachable', MESSAGES.unreachable, detail)
  }
}

class GiteaTransportError extends Error {}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/** 单次请求共享 deadline：剩余预算 ≤0 时直接按失败处理，不再发请求。 */
async function fetchWithin(
  url: string,
  init: RequestInit,
  deadline: number,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new GiteaTransportError('deadline')
  try {
    return await fetchImpl(url, {
      ...init,
      signal: AbortSignal.timeout(Math.max(1, remaining)),
    })
  } catch {
    throw new GiteaTransportError('request')
  }
}

function timeoutOf(options: GiteaOrgProbeOptions): number {
  return options.timeoutMs ?? GITEA_ORG_TIMEOUT_MS
}

async function probeOutcome(
  config: GiteaOrgConfigRead,
  deadline: number,
  fetchImpl: typeof fetch,
): Promise<GiteaOrgProbe> {
  if (config.missing.length > 0) return { kind: 'config-missing' }
  const issue = validateGiteaBaseUrl(config.giteaUrl)
  if (issue) return { kind: 'invalid-url', message: issue }
  const baseUrl = normalizeGiteaBaseUrl(config.giteaUrl)
  const headers = { authorization: `token ${config.serviceToken}`, accept: 'application/json' }

  let userResponse: Response
  try {
    userResponse = await fetchWithin(
      baseUrl + USER_PATH,
      { method: 'GET', headers },
      deadline,
      fetchImpl,
    )
  } catch {
    return { kind: 'unreachable', message: '连接失败或超时（5s）' }
  }
  if (userResponse.status === 401 || userResponse.status === 403)
    return { kind: 'token-rejected', endpoint: 'user', status: userResponse.status }
  if (!userResponse.ok) return { kind: 'http-error', endpoint: 'user', status: userResponse.status }
  const user = await readJson(userResponse)
  if (
    !isRecord(user) ||
    typeof user.login !== 'string' ||
    user.login.length === 0 ||
    typeof user.is_admin !== 'boolean'
  )
    return { kind: 'not-gitea' }
  if (user.is_admin !== true) return { kind: 'not-admin' }

  let orgResponse: Response
  try {
    orgResponse = await fetchWithin(
      baseUrl + orgPath(config.orgName),
      { method: 'GET', headers },
      deadline,
      fetchImpl,
    )
  } catch {
    return { kind: 'unreachable', message: '连接失败或超时（5s）' }
  }
  if (orgResponse.status === 200) return { kind: 'org-exists' }
  if (orgResponse.status === 404) return { kind: 'org-missing' }
  if (orgResponse.status === 401) return { kind: 'token-rejected', endpoint: 'org', status: 401 }
  if (orgResponse.status === 403) return { kind: 'org-scope', status: 403 }
  return { kind: 'http-error', endpoint: 'org', status: orgResponse.status }
}

async function probeWithin(
  config: GiteaOrgConfigRead,
  deadline: number,
  fetchImpl: typeof fetch,
): Promise<GiteaOrgStatus> {
  const probe = await probeOutcome(config, deadline, fetchImpl)
  return mapGiteaOrgProbe(config, probe)
}

/** 只读检查：不抛业务错误，所有失败都进状态。 */
export async function probeGiteaOrg(
  config: GiteaOrgConfigRead,
  options: GiteaOrgProbeOptions = {},
): Promise<GiteaOrgStatus> {
  const deadline = Date.now() + timeoutOf(options)
  return probeWithin(config, deadline, options.fetchImpl ?? fetch)
}

type RecheckResult = 'exists' | 'missing' | 'token' | 'scope' | 'unreachable'

/** POST 409/422 后的并发收敛：再读一次组织是否存在。 */
async function recheckOrg(
  baseUrl: string,
  headers: Record<string, string>,
  orgName: string,
  deadline: number,
  fetchImpl: typeof fetch,
): Promise<RecheckResult> {
  let response: Response
  try {
    response = await fetchWithin(
      baseUrl + orgPath(orgName),
      { method: 'GET', headers },
      deadline,
      fetchImpl,
    )
  } catch {
    return 'unreachable'
  }
  if (response.status === 200) return 'exists'
  if (response.status === 401) return 'token'
  if (response.status === 403) return 'scope'
  if (response.status === 404) return 'missing'
  return 'unreachable'
}

/**
 * 组织初始化：不存在则建 private 组织；已存在直接返回。
 * 先验 is_admin，非管理员在 POST 之前返回，绝不把组织建到那个用户名下。
 */
export async function ensureGiteaOrg(
  config: GiteaOrgConfigRead,
  options: GiteaOrgProbeOptions = {},
): Promise<{ snapshot: GiteaOrgStatus; created: boolean }> {
  const deadline = Date.now() + timeoutOf(options)
  const fetchImpl = options.fetchImpl ?? fetch
  const snapshot = await probeWithin(config, deadline, fetchImpl)
  if (snapshot.state === 'ready') return { snapshot, created: false }
  if (snapshot.state !== 'org-missing') throw giteaOrgErrorFor(snapshot)

  const baseUrl = normalizeGiteaBaseUrl(config.giteaUrl)
  const headers = {
    authorization: `token ${config.serviceToken}`,
    accept: 'application/json',
    'content-type': 'application/json',
  }
  let response: Response
  try {
    response = await fetchWithin(
      baseUrl + ORGS_PATH,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ username: config.orgName, visibility: 'private' }),
      },
      deadline,
      fetchImpl,
    )
  } catch {
    throw new GiteaOrgError(
      'gitea_unreachable',
      MESSAGES.unreachable,
      'POST /api/v1/orgs 连接失败或超时',
    )
  }
  if (response.ok) return { snapshot: readyStatus(config), created: true }
  if (response.status === 401)
    throw new GiteaOrgError(
      'gitea_service_token_invalid',
      MESSAGES.tokenInvalid,
      'POST /api/v1/orgs 返回 HTTP 401',
    )
  if (response.status === 403)
    throw new GiteaOrgError(
      'gitea_org_no_permission',
      MESSAGES.orgScope,
      'POST /api/v1/orgs 返回 HTTP 403（required write:organization）',
    )

  if (response.status === 409 || response.status === 422) {
    const recheck = await recheckOrg(baseUrl, headers, config.orgName, deadline, fetchImpl)
    if (recheck === 'exists') return { snapshot: readyStatus(config), created: false }
    if (recheck === 'token')
      throw new GiteaOrgError(
        'gitea_service_token_invalid',
        MESSAGES.tokenInvalid,
        `POST /api/v1/orgs 返回 HTTP ${response.status}，补查返回 HTTP 401`,
      )
    if (recheck === 'scope')
      throw new GiteaOrgError(
        'gitea_org_no_permission',
        MESSAGES.orgScope,
        `POST /api/v1/orgs 返回 HTTP ${response.status}，补查返回 HTTP 403`,
      )
    if (recheck === 'missing') {
      // 补查 404：名字确实被占（个人用户 / 其它组织 / 非法字符）。
      throw new GiteaOrgError(
        'gitea_org_name_taken',
        MESSAGES.nameTaken,
        `POST /api/v1/orgs 返回 HTTP ${response.status}，补查仍不存在`,
      )
    }
    if (recheck === 'unreachable') {
      // 补查网络 / 5xx：无法确认是并发建好还是名字被占，如实报不可达。
      throw new GiteaOrgError(
        'gitea_unreachable',
        MESSAGES.unreachable,
        `POST /api/v1/orgs 返回 HTTP ${response.status}，补查失败`,
      )
    }
  }

  throw new GiteaOrgError(
    'gitea_unreachable',
    MESSAGES.httpError,
    `POST /api/v1/orgs 返回 HTTP ${response.status}`,
  )
}
