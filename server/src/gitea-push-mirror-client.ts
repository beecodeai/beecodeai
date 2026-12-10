import type { ServerOrm } from './db/database.js'
import { normalizeGiteaBaseUrl, readGiteaOrgConfig, validateGiteaBaseUrl } from './gitea-config.js'
import { giteaOrgErrorFor, mapGiteaOrgProbe } from './gitea-org.js'
import {
  disabled,
  GITEA_PUSH_MIRROR_MESSAGES,
  type GiteaPushMirror,
  GiteaPushMirrorError,
  isRecord,
  MIRRORS_PATH,
  repoMissing,
  SYNC_PATH,
  serviceTokenInvalid,
  toGiteaPushMirrorError,
} from './gitea-push-mirror-contract.js'
import { toGiteaPushMirror } from './gitea-push-mirror-mapping.js'
import {
  GITEA_REPO_MESSAGES,
  type GiteaCallContext,
  remainingMs,
  requestRaw,
} from './gitea-repo.js'
import type { SecretBox } from './secret-box.js'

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

export async function createCallContext(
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
export async function listMirrorsOrDisabled(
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
