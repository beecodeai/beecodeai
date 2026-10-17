/**
 * Gitea 连接探测：GET /api/v1/version + GET /api/v1/user（校验 is_admin）。
 *
 * 只做「读」：不改 Gitea 任何状态。响应形状显式校验——地址填成普通 Web 服务时，200 也可能
 * 返回 HTML 或空对象，必须归为「该地址不是 Gitea 服务」而不是假成功或 InternalError。
 */

const GITEA_REQUEST_TIMEOUT_MS = 5_000

const MESSAGE_UNREACHABLE = '连接 Gitea 失败，请检查地址与网络'
const MESSAGE_NOT_GITEA = '该地址不是 Gitea 服务，请检查地址'
const MESSAGE_TOKEN_INVALID = '服务令牌权限不足，需要管理员令牌'
const MESSAGE_NOT_ADMIN = '服务令牌不是管理员令牌'

export type GiteaProbeErrorCode = 'gitea_service_token_invalid' | 'gitea_unreachable'

export class GiteaProbeError extends Error {
  constructor(
    readonly code: GiteaProbeErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'GiteaProbeError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/**
 * Gitea 对 /version 也会解析 Authorization（该端点虽公开，令牌无效时同样返回 401），
 * 所以两个请求都要先判断 401/403，统一归为令牌问题，不能当成不可达。
 */
function assertTokenAccepted(response: Response): void {
  if (response.status === 401 || response.status === 403)
    throw new GiteaProbeError('gitea_service_token_invalid', MESSAGE_TOKEN_INVALID)
}

export async function testGiteaConnection(
  baseUrl: string,
  serviceToken: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<{ version: string }> {
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? GITEA_REQUEST_TIMEOUT_MS

  async function get(path: string): Promise<Response> {
    try {
      return await fetchImpl(baseUrl + path, {
        method: 'GET',
        headers: { authorization: 'token ' + serviceToken, accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new GiteaProbeError('gitea_unreachable', MESSAGE_UNREACHABLE)
    }
  }

  const versionResponse = await get('/api/v1/version')
  assertTokenAccepted(versionResponse)
  if (!versionResponse.ok) throw new GiteaProbeError('gitea_unreachable', MESSAGE_UNREACHABLE)
  const versionBody = await readJson(versionResponse)
  const version =
    isRecord(versionBody) && typeof versionBody.version === 'string'
      ? versionBody.version.trim()
      : ''
  if (!version) throw new GiteaProbeError('gitea_unreachable', MESSAGE_NOT_GITEA)

  const userResponse = await get('/api/v1/user')
  assertTokenAccepted(userResponse)
  if (!userResponse.ok) throw new GiteaProbeError('gitea_unreachable', MESSAGE_UNREACHABLE)
  const userBody = await readJson(userResponse)
  if (!isRecord(userBody)) throw new GiteaProbeError('gitea_unreachable', MESSAGE_NOT_GITEA)
  if (userBody.is_admin !== true)
    throw new GiteaProbeError('gitea_service_token_invalid', MESSAGE_NOT_ADMIN)

  return { version }
}
