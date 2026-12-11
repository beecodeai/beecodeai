import type { GiteaOrgConfigRead } from './gitea-config.js'
import { findGiteaUser, GiteaDeviceError } from './gitea-device.js'
import { GiteaOrgError, type GiteaOrgErrorCode } from './gitea-org.js'

/**
 * 内置 Gitea 的 Gitea API 客户端（组织 / 团队 / 仓库 / 成员）。
 *
 * 口径（设计 v8 + 实测 1.27.3，改这里先改提案）：
 * - 所有请求共用调用方传进来的 deadline；单次请求 min(8s, 剩余)，剩余 <=0 直接按超时失败。
 * - 401 一律 gitea_service_token_invalid；403 在普通仓库/团队端点也按令牌权限不足处理
 *   （组织 scope 的 403 由 ensureGiteaOrg 单独映射成 gitea_org_no_permission）。
 * - 「404 = 已达成」只用于撤销类操作（移团队）；仓库查询 404 是 gitea_repo_missing。
 * - 团队同名不按名复用：POST 409/422 -> gitea_name_conflict（名字可预测，按名接管会把别人的成员带进来）。
 * - 仓库复用只认「我们自己遗留的未关联仓库」：未归档、非拉取镜像、团队只有 Owners 或当前团队、
 *   无 collaborator / hook / deploy key；其余一律 gitea_name_conflict。
 */

export const GITEA_SYNC_BUDGET_MS = 20_000
export const GITEA_REQUEST_TIMEOUT_MS = 8_000

export const GITEA_TEAM_UNITS = [
  'repo.code',
  'repo.issues',
  'repo.pulls',
  'repo.releases',
  'repo.wiki',
  'repo.projects',
  'repo.packages',
  'repo.actions',
] as const

export type GiteaRepoErrorCode =
  | GiteaOrgErrorCode
  | 'gitea_name_conflict'
  | 'gitea_repo_state_invalid'
  | 'gitea_repo_missing'
  | 'gitea_provision_failed'

export class GiteaRepoError extends Error {
  constructor(
    readonly code: GiteaRepoErrorCode,
    message: string,
    readonly detail?: string,
  ) {
    super(message)
    this.name = 'GiteaRepoError'
  }
}

export const GITEA_REPO_MESSAGES = {
  unreachable: '连接 Gitea 失败，请检查 Gitea 地址与网络后重试。',
  timeout: '连接 Gitea 超时（20s），请稍后重试。',
  serviceTokenInvalid: '服务令牌无效或权限不足，请换成 Gitea 管理员令牌后保存。',
  nameConflict: (name: string, kind: 'repo' | 'team') =>
    'Gitea 中已存在同名' +
    (kind === 'team' ? '团队' : '仓库') +
    '「' +
    name +
    '」，系统不会覆盖。请先在 Gitea 中删除或改名它，再回来重试。',
  repoStateInvalid: (reason: string) =>
    `Gitea 仓库状态不符合预期：${reason}。请检查该仓库的归属组织、归档 / 镜像状态后重试。`,
  repoMissing:
    'Gitea 仓库已被删除，普通重试不会重建。可在代码库详情页重试时选择重新创建（新建空仓库，历史提交不会恢复）。',
  repoOwnedByOther: (name: string) =>
    'Gitea 仓库「' +
    name +
    '」已被另一个代码库记录占用，系统不会认领。请先在 Gitea 处理该仓库再重试。',
  provisionFailed: '创建内置 Gitea 仓库失败，请稍后重试；如持续失败请联系管理员。',
} as const

export type GiteaRepo = {
  id: number
  name: string
  ownerLogin: string
  defaultBranch: string
  empty: boolean
  mirror: boolean
  archived: boolean
}

export type GiteaTeam = {
  id: number
  name: string
  includesAllRepositories: boolean
  /** Gitea 1.27 对自定义 units 的团队返回 none；实际权限看 unitsMap。 */
  permission: string
  units: string[]
  unitsMap: Record<string, string>
}

export type GiteaCallContext = {
  baseUrl: string
  token: string
  org: string
  deadline: number
  fetchImpl: typeof fetch
}

export function remainingMs(deadline: number): number {
  return Math.max(0, deadline - Date.now())
}

/** 单次外部调用预算：min(8s, 20s 剩余)。 */
export function callTimeoutMs(deadline: number): number {
  return Math.min(GITEA_REQUEST_TIMEOUT_MS, remainingMs(deadline))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toRepo(body: unknown): GiteaRepo | null {
  if (!isRecord(body) || typeof body.id !== 'number' || typeof body.name !== 'string') return null
  const owner = isRecord(body.owner) ? body.owner : null
  if (!owner || typeof owner.login !== 'string') return null
  return {
    id: Number(body.id),
    name: String(body.name),
    ownerLogin: String(owner.login),
    defaultBranch: typeof body.default_branch === 'string' ? body.default_branch : '',
    empty: body.empty === true,
    mirror: body.mirror === true,
    archived: body.archived === true,
  }
}

function toTeam(body: unknown): GiteaTeam | null {
  if (!isRecord(body) || typeof body.id !== 'number' || typeof body.name !== 'string') return null
  const unitsMap =
    isRecord(body.units_map) &&
    Object.values(body.units_map).every((value) => typeof value === 'string')
      ? (body.units_map as Record<string, string>)
      : {}
  return {
    id: Number(body.id),
    name: String(body.name),
    includesAllRepositories: body.includes_all_repositories === true,
    permission: typeof body.permission === 'string' ? body.permission : 'none',
    units: Array.isArray(body.units)
      ? body.units.filter((unit): unit is string => typeof unit === 'string')
      : Object.keys(unitsMap),
    unitsMap,
  }
}

function unreachable(detail?: string): GiteaRepoError {
  return new GiteaRepoError('gitea_unreachable', GITEA_REPO_MESSAGES.unreachable, detail)
}

function timeoutError(detail?: string): GiteaRepoError {
  return new GiteaRepoError('gitea_unreachable', GITEA_REPO_MESSAGES.timeout, detail)
}

function serviceTokenInvalid(detail?: string): GiteaRepoError {
  return new GiteaRepoError(
    'gitea_service_token_invalid',
    GITEA_REPO_MESSAGES.serviceTokenInvalid,
    detail,
  )
}

function provisionFailed(detail?: string): GiteaRepoError {
  return new GiteaRepoError('gitea_provision_failed', GITEA_REPO_MESSAGES.provisionFailed, detail)
}

function stateInvalid(reason: string, detail?: string): GiteaRepoError {
  return new GiteaRepoError(
    'gitea_repo_state_invalid',
    GITEA_REPO_MESSAGES.repoStateInvalid(reason),
    detail,
  )
}

function nameConflict(name: string, kind: 'repo' | 'team', detail?: string): GiteaRepoError {
  return new GiteaRepoError(
    'gitea_name_conflict',
    GITEA_REPO_MESSAGES.nameConflict(name, kind),
    detail,
  )
}

/**
 * 原始请求：只做统一的鉴权头 / 超时 / 网络错误映射，不把 401/403 归成令牌失效。
 *
 * push mirror 需要自己区分两类 401：Gitea 拒绝访问内网目标时返回
 * {"message":"Permission denied"}（SSRF 面），服务令牌失效是另一种；后台同步还需要
 * 显式传 `timeoutMs`（整仓同步按 mirror 数×300s+60s，不能被默认 8s 截断）。
 */
export async function requestRaw(
  ctx: GiteaCallContext,
  path: string,
  init: RequestInit = {},
  timeoutMs = callTimeoutMs(ctx.deadline),
): Promise<Response> {
  if (timeoutMs <= 0) throw timeoutError(path)
  try {
    return await ctx.fetchImpl(ctx.baseUrl + path, {
      ...init,
      headers: {
        authorization: `token ${ctx.token}`,
        accept: 'application/json',
        'content-type': 'application/json',
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    })
  } catch {
    throw remainingMs(ctx.deadline) <= 0 ? timeoutError(path) : unreachable(path)
  }
}

/** 发一次请求；401/403 统一归令牌，网络/超时统一归不可达。 */
async function request(
  ctx: GiteaCallContext,
  path: string,
  init: RequestInit = {},
): Promise<Response> {
  const response = await requestRaw(ctx, path, init)
  if (response.status === 401 || response.status === 403)
    throw serviceTokenInvalid(`${path} 返回 HTTP ${response.status}`)
  return response
}

async function jsonOf(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

/** 用服务令牌解析某个本地用户的当前 Gitea username；没登录过返回 null。 */
export async function resolveGiteaUsername(
  ctx: GiteaCallContext,
  userId: number,
): Promise<string | null> {
  try {
    const found = await findGiteaUser(ctx.baseUrl, ctx.token, String(userId), {
      stage: 'configure',
      timeoutMs: Math.max(1, callTimeoutMs(ctx.deadline)),
      fetchImpl: ctx.fetchImpl,
    })
    return found?.username ?? null
  } catch (error) {
    if (error instanceof GiteaDeviceError) {
      if (error.code === 'gitea_unreachable') throw unreachable('findGiteaUser')
      if (error.code === 'gitea_service_token_invalid') throw serviceTokenInvalid('findGiteaUser')
      throw provisionFailed(error.message)
    }
    throw error
  }
}

/** 组织初始化：不存在则建 private；错误沿用 gitea-org 的映射。 */
export async function ensureRepoOrg(
  ctx: GiteaCallContext,
  config: GiteaOrgConfigRead,
): Promise<void> {
  const { ensureGiteaOrg } = await import('./gitea-org.js')
  await ensureGiteaOrg(config, {
    timeoutMs: Math.max(1, callTimeoutMs(ctx.deadline)),
    fetchImpl: ctx.fetchImpl,
  })
}

export async function getTeam(ctx: GiteaCallContext, teamId: number): Promise<GiteaTeam | null> {
  const response = await request(ctx, `/api/v1/teams/${teamId}`)
  if (response.status === 404) return null
  if (!response.ok) throw unreachable(`GET /teams/${teamId} 返回 HTTP ${response.status}`)
  const team = toTeam(await jsonOf(response))
  if (!team) throw provisionFailed('团队响应格式不符合预期')
  return team
}

export async function createTeam(ctx: GiteaCallContext, name: string): Promise<GiteaTeam> {
  const response = await request(ctx, `/api/v1/orgs/${encodeURIComponent(ctx.org)}/teams`, {
    method: 'POST',
    body: JSON.stringify({ name, permission: 'write', units: [...GITEA_TEAM_UNITS] }),
  })
  if (response.status === 409 || response.status === 422)
    throw nameConflict(name, 'team', `POST /orgs/${ctx.org}/teams 返回 HTTP ${response.status}`)
  if (!response.ok) throw unreachable(`POST /orgs/${ctx.org}/teams 返回 HTTP ${response.status}`)
  const team = toTeam(await jsonOf(response))
  if (!team) throw provisionFailed('建团队响应格式不符合预期')
  return team
}

/**
 * 收敛已有团队的 units：Gitea 1.27 对带自定义 units 的团队把 permission 报成 none，
 * 实际访问由 units_map 决定；只缺 unit 时才 PATCH，避免每次同步都写。
 */
export async function ensureTeamAccess(ctx: GiteaCallContext, team: GiteaTeam): Promise<GiteaTeam> {
  const needsPermission = team.permission === 'admin' || team.permission === 'read'
  const needsUnitWrite = GITEA_TEAM_UNITS.some(
    (unit) => team.unitsMap[unit] === 'read' || team.unitsMap[unit] === 'admin',
  )
  // 缺 key 视为需要补齐；显式 none 是团队自己的配置，保留不动。
  const needsMissingUnit = GITEA_TEAM_UNITS.some((unit) => team.unitsMap[unit] === undefined)
  if (!needsPermission && !needsUnitWrite && !needsMissingUnit) return team
  // PATCH units 是整体替换：传当前非 none 的 unit（缺失的补 write），别把显式 none 写回去。
  const units = GITEA_TEAM_UNITS.filter((unit) => team.unitsMap[unit] !== 'none')
  const body: { permission?: string; units?: string[] } = {}
  // 已是 write 时也显式带上，保持管理端「units 收敛」的既有 PATCH 形态；none 不强行改。
  if (needsPermission || team.permission === 'write') body.permission = 'write'
  // 团队被设成 admin/read 但全都没有 units：按完整 8 个写回，避免降成无权限。
  body.units = needsPermission && units.length === 0 ? [...GITEA_TEAM_UNITS] : units
  return await updateTeam(ctx, team.id, body)
}

export async function updateTeam(
  ctx: GiteaCallContext,
  teamId: number,
  options: { name?: string; permission?: string; units?: readonly string[] },
): Promise<GiteaTeam> {
  const body: Record<string, unknown> = {}
  if (options.name !== undefined) body.name = options.name
  if (options.permission !== undefined) body.permission = options.permission
  if (options.units !== undefined) body.units = [...options.units]
  const path = `/api/v1/teams/${String(teamId)}`
  const response = await request(ctx, path, {
    method: 'PATCH',
    body: JSON.stringify(body),
  })
  if (response.status === 409 || response.status === 422) {
    if (options.name !== undefined)
      throw nameConflict(options.name, 'team', `PATCH 团队返回 HTTP ${String(response.status)}`)
    throw provisionFailed(`PATCH 团队 units 返回 HTTP ${String(response.status)}`)
  }
  if (response.status === 500 && options.name !== undefined) {
    // Gitea 1.27.3 实测：团队改名撞名返回 500 + "team already exists"，不是 409/422。
    const body = await jsonOf(response)
    const message =
      typeof body === 'object' && body !== null && 'message' in body
        ? String((body as { message?: unknown }).message ?? '')
        : ''
    if (message.includes('already exists')) throw nameConflict(options.name, 'team', message)
    throw unreachable(`PATCH ${path} 返回 HTTP 500`)
  }
  if (response.status === 404) throw provisionFailed(`PATCH ${path} 返回 404`)
  if (!response.ok) throw unreachable(`PATCH ${path} 返回 HTTP ${String(response.status)}`)
  const team = toTeam(await jsonOf(response))
  if (!team) throw provisionFailed('团队响应格式不符合预期')
  return team
}

export async function renameTeam(
  ctx: GiteaCallContext,
  teamId: number,
  name: string,
): Promise<GiteaTeam> {
  const response = await request(ctx, `/api/v1/teams/${teamId}`, {
    method: 'PATCH',
    body: JSON.stringify({ name }),
  })
  if (response.status === 409 || response.status === 422)
    throw nameConflict(name, 'team', `PATCH /teams/${teamId} 返回 HTTP ${response.status}`)
  if (response.status === 500) {
    // Gitea 1.27.3 实测：团队改名撞名返回 500 + "team already exists"。
    const body = await jsonOf(response)
    const message =
      typeof body === 'object' && body !== null && 'message' in body
        ? String((body as { message?: unknown }).message ?? '')
        : ''
    if (message.includes('already exists')) throw nameConflict(name, 'team', message)
    throw unreachable(`PATCH /teams/${teamId} 返回 HTTP 500`)
  }
  if (response.status === 404) throw provisionFailed(`PATCH /teams/${teamId} 返回 404`)
  if (!response.ok) throw unreachable(`PATCH /teams/${teamId} 返回 HTTP ${response.status}`)
  const team = toTeam(await jsonOf(response))
  if (!team) throw provisionFailed('团队改名响应格式不符合预期')
  return team
}

export async function getRepoById(
  ctx: GiteaCallContext,
  repoId: number,
): Promise<GiteaRepo | null> {
  const response = await request(ctx, `/api/v1/repositories/${repoId}`)
  if (response.status === 404) return null
  if (!response.ok) throw unreachable(`GET /repositories/${repoId} 返回 HTTP ${response.status}`)
  const repo = toRepo(await jsonOf(response))
  if (!repo) throw provisionFailed('仓库响应格式不符合预期')
  return repo
}

export async function getRepoByName(
  ctx: GiteaCallContext,
  name: string,
): Promise<GiteaRepo | null> {
  const response = await request(
    ctx,
    `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(name)}`,
  )
  if (response.status === 404) return null
  if (!response.ok) throw unreachable(`GET /repos/${ctx.org}/${name} 返回 HTTP ${response.status}`)
  const repo = toRepo(await jsonOf(response))
  if (!repo) throw provisionFailed('仓库响应格式不符合预期')
  return repo
}

/** 首次建仓：private + auto_init + main；409 表示并发建仓，调用方重查后复用。 */
export async function createRepo(
  ctx: GiteaCallContext,
  name: string,
): Promise<GiteaRepo | 'conflict'> {
  const response = await request(ctx, `/api/v1/orgs/${encodeURIComponent(ctx.org)}/repos`, {
    method: 'POST',
    body: JSON.stringify({ name, private: true, auto_init: true, default_branch: 'main' }),
  })
  if (response.status === 409) return 'conflict'
  if (response.status === 422) throw nameConflict(name, 'repo', '建仓返回 HTTP 422')
  if (!response.ok) throw unreachable(`POST /orgs/${ctx.org}/repos 返回 HTTP ${response.status}`)
  const repo = toRepo(await jsonOf(response))
  if (!repo) throw provisionFailed('建仓响应格式不符合预期')
  return repo
}

export async function renameRepo(
  ctx: GiteaCallContext,
  currentName: string,
  name: string,
  repoId?: number,
): Promise<GiteaRepo> {
  const patch = (from: string) =>
    request(ctx, `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(from)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name }),
    })
  let response = await patch(currentName)
  if (response.status === 404 && repoId !== undefined) {
    // 并发改名把仓库改到了别的名字：按 id 重读当前名再改一次，不把瞬时 404 当仓库丢失。
    const byId = await getRepoById(ctx, repoId)
    if (byId) {
      if (byId.name === name) return byId
      response = await patch(byId.name)
    }
  }
  if (response.status === 409 || response.status === 422)
    throw nameConflict(
      name,
      'repo',
      `PATCH /repos/${ctx.org}/${currentName} 返回 HTTP ${response.status}`,
    )
  if (response.status === 404)
    throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing, '改名返回 404')
  if (!response.ok)
    throw unreachable(`PATCH /repos/${ctx.org}/${currentName} 返回 HTTP ${response.status}`)
  const repo = toRepo(await jsonOf(response))
  if (!repo) throw provisionFailed('仓库改名响应格式不符合预期')
  return repo
}

/** 复用空仓：用 README 初始化一次；branch 必须是仓库自己的默认分支。 */
export async function initRepoReadme(
  ctx: GiteaCallContext,
  name: string,
  branch: string,
  displayName: string,
): Promise<void> {
  const response = await request(
    ctx,
    '/api/v1/repos/' +
      encodeURIComponent(ctx.org) +
      '/' +
      encodeURIComponent(name) +
      '/contents/README.md',
    {
      method: 'POST',
      body: JSON.stringify({
        content: Buffer.from(`# ${displayName}\n`).toString('base64'),
        branch,
        message: '初始化 README',
      }),
    },
  )
  if (response.ok) return
  if (response.status === 422) {
    // Gitea 1.27.3 实测：重复初始化返回 422 + "repository file already exists"。
    const body = await jsonOf(response)
    const message =
      typeof body === 'object' && body !== null && 'message' in body
        ? String((body as { message?: unknown }).message ?? '')
        : ''
    if (message.includes('repository file already exists')) return
  }
  throw stateInvalid(
    `无法初始化空仓库（HTTP ${response.status}）`,
    `POST contents/README.md 返回 HTTP ${response.status}`,
  )
}

export async function attachRepoToTeam(
  ctx: GiteaCallContext,
  teamId: number,
  repoName: string,
  repoId?: number,
): Promise<void> {
  const put = (name: string) =>
    request(
      ctx,
      '/api/v1/teams/' +
        teamId +
        '/repos/' +
        encodeURIComponent(ctx.org) +
        '/' +
        encodeURIComponent(name),
      { method: 'PUT' },
    )
  let response = await put(repoName)
  if (response.status === 404 && repoId !== undefined) {
    // 团队同步/仓库收敛期间并发改名：按 id 拿当前名重试，不按旧名判仓库丢失。
    const byId = await getRepoById(ctx, repoId)
    if (byId && byId.name !== repoName) response = await put(byId.name)
    else if (!byId) throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing)
  }
  if (response.status === 200 || response.status === 201 || response.status === 204) return
  if (response.status === 422) return // already added
  if (response.status === 404) {
    // 404 可能是仓库已删，也可能只是团队/仓库关系端点异常；先按名重查再定性。
    const found = await getRepoByName(ctx, repoName)
    if (!found) throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing)
  }
  throw provisionFailed(`挂团队返回 HTTP ${response.status}`)
}

export async function detachRepoFromTeam(
  ctx: GiteaCallContext,
  teamId: number,
  repoName: string,
): Promise<void> {
  const response = await request(
    ctx,
    '/api/v1/teams/' +
      teamId +
      '/repos/' +
      encodeURIComponent(ctx.org) +
      '/' +
      encodeURIComponent(repoName),
    { method: 'DELETE' },
  )
  if (response.status === 200 || response.status === 204 || response.status === 404) return
  if (response.status === 422) return
  throw provisionFailed(`移团队返回 HTTP ${response.status}`)
}

/** 按名查团队（Gitea 1.27.3 用 search 端点，再按精确名过滤）。 */
export async function getTeamByName(
  ctx: GiteaCallContext,
  name: string,
): Promise<GiteaTeam | null> {
  const response = await request(
    ctx,
    `/api/v1/orgs/${encodeURIComponent(ctx.org)}/teams/search?q=${encodeURIComponent(name)}&limit=50`,
  )
  if (!response.ok)
    throw unreachable(`GET /orgs/${ctx.org}/teams/search 返回 HTTP ${String(response.status)}`)
  const body = await jsonOf(response)
  const list = Array.isArray(body)
    ? body
    : typeof body === 'object' && body !== null && Array.isArray((body as { data?: unknown }).data)
      ? (body as { data: unknown[] }).data
      : null
  if (list === null) return null
  for (const item of list) {
    const team = toTeam(item)
    if (team && team.name === name) return team
  }
  return null
}

/** 团队当前挂着的仓库（按 id 判归属用）。Gitea 1.27.3：GET /teams/{id}/repos，默认 30/页，必须翻页拉全。 */
export async function listTeamRepos(
  ctx: GiteaCallContext,
  teamId: number,
): Promise<Array<{ id: number; name: string }>> {
  const limit = 50
  const out: Array<{ id: number; name: string }> = []
  for (let page = 1; ; page += 1) {
    const response = await request(
      ctx,
      `/api/v1/teams/${String(teamId)}/repos?page=${String(page)}&limit=${String(limit)}`,
    )
    if (!response.ok)
      throw unreachable(`GET /teams/${String(teamId)}/repos 返回 HTTP ${String(response.status)}`)
    const body = await jsonOf(response)
    if (!Array.isArray(body)) throw provisionFailed('团队仓库响应格式不符合预期')
    for (const item of body) {
      const repo = toRepo(item)
      if (repo) out.push({ id: repo.id, name: repo.name })
    }
    if (body.length < limit) return out
  }
}

export async function listRepoTeams(ctx: GiteaCallContext, repoName: string): Promise<GiteaTeam[]> {
  const response = await request(
    ctx,
    `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}/teams`,
  )
  if (response.status === 404)
    throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing)
  if (!response.ok) throw unreachable(`GET repo teams 返回 HTTP ${response.status}`)
  const body = await jsonOf(response)
  if (!Array.isArray(body)) throw provisionFailed('仓库团队列表响应格式不符合预期')
  return body.map(toTeam).filter((team): team is GiteaTeam => team !== null)
}

export type GiteaCollaborator = { login: string }

/** 列出仓库全部协作者（分页，最多 20 页）；仓库不存在 -> gitea_repo_missing。 */
export async function listRepoCollaborators(
  ctx: GiteaCallContext,
  repoName: string,
): Promise<GiteaCollaborator[]> {
  const all: GiteaCollaborator[] = []
  for (let page = 1; page <= 20; page += 1) {
    const response = await request(
      ctx,
      `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}/collaborators?page=${page}&limit=50`,
    )
    if (response.status === 404)
      throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing)
    if (!response.ok) throw unreachable(`GET collaborators 返回 HTTP ${response.status}`)
    const body = await jsonOf(response)
    if (!Array.isArray(body)) throw provisionFailed('协作者列表响应格式不符合预期')
    const pageItems = body
      .map((entry) => (isRecord(entry) && typeof entry.login === 'string' ? entry.login : null))
      .filter((login): login is string => login !== null)
    all.push(...pageItems.map((login) => ({ login })))
    if (body.length < 50) break
  }
  return all
}

/** 查某个协作者的权限；不是协作者/仓库不存在返回 null。 */
export async function getRepoCollaboratorPermission(
  ctx: GiteaCallContext,
  repoName: string,
  login: string,
): Promise<string | null> {
  const response = await request(
    ctx,
    `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}/collaborators/${encodeURIComponent(login)}/permission`,
  )
  if (response.status === 404) return null
  if (!response.ok) throw unreachable(`GET collaborator permission 返回 HTTP ${response.status}`)
  const body = await jsonOf(response)
  return isRecord(body) && typeof body.permission === 'string' ? body.permission : null
}

/** 加/改协作者权限（PUT 幂等）。 */
export async function putRepoCollaborator(
  ctx: GiteaCallContext,
  repoName: string,
  login: string,
  permission: 'admin' | 'write' | 'read',
): Promise<void> {
  const response = await request(
    ctx,
    `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}/collaborators/${encodeURIComponent(login)}`,
    { method: 'PUT', body: JSON.stringify({ permission }) },
  )
  if (response.status === 404)
    throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing)
  if (response.status === 200 || response.status === 201 || response.status === 204) return
  throw provisionFailed(`PUT collaborator 返回 HTTP ${response.status}`)
}

/** 删协作者；404 视为已不存在。 */
export async function removeRepoCollaborator(
  ctx: GiteaCallContext,
  repoName: string,
  login: string,
): Promise<void> {
  const response = await request(
    ctx,
    `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}/collaborators/${encodeURIComponent(login)}`,
    { method: 'DELETE' },
  )
  if (response.status === 200 || response.status === 204 || response.status === 404) return
  throw provisionFailed(`DELETE collaborator 返回 HTTP ${response.status}`)
}

/** 归档仓库（只读）；已归档再 PATCH 幂等。 */
export async function archiveRepo(ctx: GiteaCallContext, repoName: string): Promise<void> {
  const response = await request(
    ctx,
    `/api/v1/repos/${encodeURIComponent(ctx.org)}/${encodeURIComponent(repoName)}`,
    { method: 'PATCH', body: JSON.stringify({ archived: true }) },
  )
  if (response.status === 404)
    throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing)
  if (response.status === 200 || response.status === 201) return
  throw stateInvalid(`归档仓库返回 HTTP ${response.status}`)
}

async function listEmptyCollection(
  ctx: GiteaCallContext,
  repoName: string,
  suffix: 'collaborators' | 'hooks' | 'keys',
): Promise<boolean> {
  const response = await request(
    ctx,
    '/api/v1/repos/' +
      encodeURIComponent(ctx.org) +
      '/' +
      encodeURIComponent(repoName) +
      '/' +
      suffix,
  )
  if (response.status === 404)
    throw new GiteaRepoError('gitea_repo_missing', GITEA_REPO_MESSAGES.repoMissing)
  if (!response.ok) throw provisionFailed(`读取 ${suffix} 返回 HTTP ${response.status}`)
  const body = await jsonOf(response)
  if (!Array.isArray(body)) throw provisionFailed(`${suffix} 响应格式不符合预期`)
  return body.length === 0
}

/**
 * 是否是可复用的「我们自己遗留的未关联仓库」。
 * 任何一项查不清都 fail closed（不认领）。
 */
export async function isReusableLeftoverRepo(
  ctx: GiteaCallContext,
  repoName: string,
  currentTeamId: number,
): Promise<boolean> {
  const teams = await listRepoTeams(ctx, repoName)
  const onlyOwnersOrCurrent = teams.every(
    (team) => team.includesAllRepositories || team.id === currentTeamId,
  )
  if (!onlyOwnersOrCurrent) return false
  const [noCollaborators, noHooks, noKeys] = await Promise.all([
    listEmptyCollection(ctx, repoName, 'collaborators'),
    listEmptyCollection(ctx, repoName, 'hooks'),
    listEmptyCollection(ctx, repoName, 'keys'),
  ])
  return noCollaborators && noHooks && noKeys
}

export type GiteaTeamMember = {
  login: string
  /** OIDC sub；本地账号可能为空串或非数字。 */
  loginName: string | null
  /** 0 = Gitea 本地账号；非 0 = 来自登录源（OIDC）。 */
  sourceId: number
}

/** 任务口径 30/页；Gitea 默认 30、最大 50（modules/setting/api.go DefaultPagingNum）。 */
const TEAM_MEMBER_PAGE_LIMIT = 30
/** 防御性上限：6000 人（200 页 * 30）+ 1 页空页确认结束；超过说明数据异常。 */
const TEAM_MEMBER_MAX_PAGES = 201

function toTeamMember(value: unknown): GiteaTeamMember | null {
  if (!isRecord(value) || typeof value.login !== 'string' || value.login === '') return null
  return {
    login: value.login,
    loginName:
      typeof value.login_name === 'string' && value.login_name !== '' ? value.login_name : null,
    sourceId: typeof value.source_id === 'number' ? value.source_id : 0,
  }
}

/** 翻页拉完整团队成员列表；login_name 是 OIDC sub，用来做稳定身份 diff。 */
export async function listTeamMembers(
  ctx: GiteaCallContext,
  teamId: number,
): Promise<GiteaTeamMember[]> {
  const all: GiteaTeamMember[] = []
  for (let page = 1; page <= TEAM_MEMBER_MAX_PAGES; page += 1) {
    const response = await request(
      ctx,
      `/api/v1/teams/${teamId}/members?page=${page}&limit=${TEAM_MEMBER_PAGE_LIMIT}`,
    )
    if (response.status === 404) throw provisionFailed(`GET /teams/${teamId}/members 返回 404`)
    if (!response.ok) throw unreachable(`GET /teams/${teamId}/members 返回 HTTP ${response.status}`)
    const body = await jsonOf(response)
    if (!Array.isArray(body)) throw provisionFailed('团队成员响应格式不符合预期')
    for (const entry of body) {
      const member = toTeamMember(entry)
      if (member) all.push(member)
    }
    // 读到空页才停；不靠「本页返回数 < 请求 limit」判断结束。
    if (body.length === 0) return all
  }
  throw provisionFailed('团队成员超过 6000 人，无法完整同步')
}

/** 撤销团队成员；404 = 已不是成员，按已达成处理。 */
export async function removeTeamMember(
  ctx: GiteaCallContext,
  teamId: number,
  username: string,
): Promise<void> {
  const response = await request(
    ctx,
    `/api/v1/teams/${teamId}/members/${encodeURIComponent(username)}`,
    { method: 'DELETE' },
  )
  if (response.status === 200 || response.status === 204 || response.status === 404) return
  if (response.status === 422) return
  throw provisionFailed(`移除团队成员返回 HTTP ${response.status}`)
}

export async function addTeamMember(
  ctx: GiteaCallContext,
  teamId: number,
  username: string,
): Promise<void> {
  const response = await request(
    ctx,
    `/api/v1/teams/${teamId}/members/${encodeURIComponent(username)}`,
    { method: 'PUT' },
  )
  if (response.status === 200 || response.status === 201 || response.status === 204) return
  if (response.status === 422) return // already member
  throw provisionFailed(`加入团队成员返回 HTTP ${response.status}`)
}

/** GiteaOrgError / GiteaDeviceError 收敛到统一的 repo 错误。 */
export function toGiteaRepoError(error: unknown): GiteaRepoError {
  if (error instanceof GiteaRepoError) return error
  if (error instanceof GiteaOrgError)
    return new GiteaRepoError(error.code, error.message, error.detail)
  if (error instanceof GiteaDeviceError) {
    if (error.code === 'gitea_unreachable') return unreachable(error.message)
    if (error.code === 'gitea_service_token_invalid') return serviceTokenInvalid(error.message)
    return provisionFailed(error.message)
  }
  return provisionFailed(error instanceof Error ? error.message : String(error))
}
