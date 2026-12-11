import type { FetchLike } from './types.js'

/**
 * 有状态的 Gitea 假服务（内置 Gitea 同步测试用）。
 *
 * 只实现 gitea-repo.ts 用到的端点；行为按 1.27.3 实测：
 * - 团队同名 422；仓库同名 409；
 * - 重复挂团队 / 加成员 204 / 422 都算已达成；
 * - 空仓 README 首提交决定默认分支（测试里显式模拟）。
 */

export type FakeGiteaRepo = {
  id: number
  name: string
  ownerLogin: string
  defaultBranch: string
  empty: boolean
  mirror: boolean
  archived: boolean
}

type FakeTeam = {
  id: number
  name: string
  includesAllRepositories: boolean
  permission: string
  units: string[]
}

export type FakeGiteaPushMirror = {
  remoteName: string
  remoteAddress: string
  remoteUsername: string
  /** 测试断言用：Gitea 实际收到的 token 写进 remote，但 API 永不回显。 */
  remotePassword: string
  interval: string
  syncOnCommit: boolean
  lastUpdate: string
  lastError: string
}

type FakeRequest = { method: string; path: string; query: URLSearchParams; body: string }

export class FakeGitea {
  readonly requests: FakeRequest[] = []
  readonly teams = new Map<number, FakeTeam>()
  readonly teamMembers = new Map<number, Set<string>>()
  readonly repos = new Map<number, FakeGiteaRepo>()
  readonly repoTeams = new Map<number, Set<number>>()
  readonly collaborators = new Map<number, unknown[]>()
  readonly hooks = new Map<number, unknown[]>()
  readonly keys = new Map<number, unknown[]>()
  /** login_name -> Gitea username；没有 = 该用户还没登录过 Gitea。 */
  readonly users = new Map<string, string>()
  /** repo id -> push mirrors（顺序即 Gitea 返回顺序）。 */
  readonly pushMirrors = new Map<number, FakeGiteaPushMirror[]>()
  pushMirrorListStatus: number | null = null
  pushMirrorCreateStatus: number | null = null
  pushMirrorDeleteStatus: number | null = null
  /** null = 按每条 last_error 自动决定 200/422；其它值原样返回（模拟超时/异常）。 */
  pushMirrorSyncStatus: number | null = null
  pushMirrorSyncDelayMs = 0
  /** 让列镜像变慢：验证「Gitea 慢时数据库连接不被事务占住」。 */
  pushMirrorListDelayMs = 0
  /** 让删镜像变慢：验证删除代码库/团队时其它请求不被堵住。 */
  pushMirrorDeleteDelayMs = 0

  org = 'beecodeai'
  userStatus: number | null = null
  userIsAdmin = true
  orgStatus = 200
  memberAddStatus: number | null = null
  teamPatchStatus: number | null = null
  /** 模拟并发建仓：POST /orgs/{org}/repos 直接 409（不落仓库）。 */
  createRepoStatus: number | null = null
  /** 让按名 GET 前 N 次返回 404（模拟 409 前的「查不到」）。 */
  nameGetMisses = 0
  /** 模拟改名后的 301：请求名 -> 实际仓库名。 */
  readonly nameRedirects = new Map<string, string>()
  /** 让指定方法/路径返回指定状态（不再走默认逻辑）。 */
  readonly overrides: Array<{ method: string; path: string; status: number; body?: unknown }> = []
  /** 测试交错：让 PUT 团队成员延迟 N ms。 */
  memberAddDelayMs = 0
  /**
   * 测试交错：命中的下一个请求先挂起，等测试 release 后再处理。
   * 用来构造确定的并发窗口（不要用 sleep 猜时序）。
   */
  private readonly holds: Array<{
    method: string
    pathIncludes?: string
    bodyIncludes?: string
    gate: Promise<void>
    onHit: () => void
  }> = []
  private nextTeamId = 100
  private nextRepoId = 1000

  constructor() {
    this.teams.set(1, {
      id: 1,
      name: 'Owners',
      includesAllRepositories: true,
      permission: 'owner',
      units: [
        'repo.code',
        'repo.issues',
        'repo.pulls',
        'repo.releases',
        'repo.wiki',
        'repo.projects',
        'repo.packages',
        'repo.actions',
      ],
    })
    this.teamMembers.set(1, new Set())
  }

  addUser(loginName: string, username: string): void {
    this.users.set(loginName, username)
  }

  /** 命中的请求先挂起；hit 在请求到达时 resolve，release 后继续处理。 */
  holdNext(match: { method: string; pathIncludes?: string; bodyIncludes?: string }): {
    hit: Promise<void>
    release: () => void
  } {
    let release = (): void => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let onHit = (): void => {}
    const hit = new Promise<void>((resolve) => {
      onHit = resolve
    })
    this.holds.push({ ...match, gate, onHit })
    return { hit, release }
  }

  createTeam(
    name: string,
    options: { includesAllRepositories?: boolean; units?: string[] } = {},
  ): FakeTeam {
    const id = this.nextTeamId++
    const team = {
      id,
      name,
      includesAllRepositories: options.includesAllRepositories ?? false,
      permission: 'write',
      units: options.units ?? [
        'repo.code',
        'repo.issues',
        'repo.pulls',
        'repo.releases',
        'repo.wiki',
        'repo.projects',
        'repo.packages',
        'repo.actions',
      ],
    }
    this.teams.set(id, team)
    this.teamMembers.set(id, new Set())
    return team
  }

  createRepo(
    name: string,
    options: Partial<Pick<FakeGiteaRepo, 'empty' | 'defaultBranch' | 'mirror' | 'archived'>> = {},
  ): FakeGiteaRepo {
    const id = this.nextRepoId++
    const repo: FakeGiteaRepo = {
      id,
      name,
      ownerLogin: this.org,
      defaultBranch: options.defaultBranch ?? 'main',
      empty: options.empty ?? false,
      mirror: options.mirror ?? false,
      archived: options.archived ?? false,
    }
    this.repos.set(id, repo)
    this.repoTeams.set(id, new Set())
    return repo
  }

  attachTeam(repo: FakeGiteaRepo, teamId: number): void {
    this.repoTeams.get(repo.id)?.add(teamId)
  }

  addPushMirror(
    repo: FakeGiteaRepo,
    options: Partial<Omit<FakeGiteaPushMirror, 'remoteName'>> = {},
  ): FakeGiteaPushMirror {
    const mirrors = this.pushMirrors.get(repo.id) ?? []
    this.pushMirrors.set(repo.id, mirrors)
    const mirror: FakeGiteaPushMirror = {
      remoteName: options.remoteName ?? `remote_${mirrors.length + 1}`,
      remoteAddress: options.remoteAddress ?? 'https://backup.example.test/team/repo.git',
      remoteUsername: options.remoteUsername ?? 'git',
      remotePassword: options.remotePassword ?? 'secret',
      interval: options.interval ?? '2h0m0s',
      syncOnCommit: options.syncOnCommit ?? true,
      lastUpdate: options.lastUpdate ?? '',
      lastError: options.lastError ?? '',
    }
    mirrors.push(mirror)
    return mirror
  }

  requestsMatching(method: string, pathPart: string): FakeRequest[] {
    return this.requests.filter(
      (request) => request.method === method && request.path.includes(pathPart),
    )
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.href : input.url,
    )
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = typeof init?.body === 'string' ? init.body : ''
    const request: FakeRequest = { method, path: url.pathname, query: url.searchParams, body }
    this.requests.push(request)

    const holdIndex = this.holds.findIndex(
      (hold) =>
        hold.method === method &&
        (hold.pathIncludes === undefined || url.pathname.includes(hold.pathIncludes)) &&
        (hold.bodyIncludes === undefined || body.includes(hold.bodyIncludes)),
    )
    const hold = holdIndex >= 0 ? this.holds[holdIndex] : undefined
    if (hold) {
      this.holds.splice(holdIndex, 1)
      hold.onHit()
      await hold.gate
    }

    const override = this.overrides.find(
      (entry) => entry.method === method && entry.path === url.pathname,
    )
    if (override) return json(override.status, override.body)

    if (url.pathname === '/api/v1/user') {
      if (this.userStatus !== null) return json(this.userStatus, {})
      return json(200, { login: 'admin', is_admin: this.userIsAdmin })
    }
    if (url.pathname === `/api/v1/orgs/${this.org}`) {
      if (this.orgStatus !== 200) return json(this.orgStatus, {})
      return json(200, { id: 9, name: this.org, visibility: 'private' })
    }
    if (url.pathname === `/api/v1/orgs/${this.org}/teams` && method === 'POST') {
      const name = readString(body, 'name')
      if (name === null) return json(422, { message: 'invalid' })
      if ([...this.teams.values()].some((team) => team.name === name))
        return json(422, { message: 'team already exists' })
      const team = this.createTeam(name)
      return json(201, this.teamBody(team))
    }
    if (url.pathname === `/api/v1/orgs/${this.org}/teams/search` && method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').toLowerCase()
      const data = [...this.teams.values()]
        .filter((team) => team.name.toLowerCase().includes(q))
        .map((team) => this.teamBody(team))
      return json(200, { ok: true, data })
    }
    if (
      url.pathname.startsWith('/api/v1/teams/') &&
      url.pathname.endsWith('/repos') &&
      method === 'GET'
    ) {
      const parts = url.pathname.split('/')
      const teamId = Number(parts[4])
      if (!this.teams.has(teamId)) return json(404, {})
      const limit = Math.max(1, Number(url.searchParams.get('limit') ?? '50'))
      const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
      const attached = [...this.repoTeams.entries()]
        .filter(([, teams]) => teams.has(teamId))
        .map(([repoId]) => this.repos.get(repoId))
        .filter((repo): repo is NonNullable<typeof repo> => repo !== undefined)
      const start = (page - 1) * limit
      return json(
        200,
        attached.slice(start, start + limit).map((repo) => this.repoBody(repo)),
      )
    }
    if (url.pathname.startsWith('/api/v1/teams/') && !url.pathname.includes('/repos/')) {
      const parts = url.pathname.split('/')
      const teamId = Number(parts[4])
      const team = this.teams.get(teamId)
      if (!team) return json(404, {})
      if (parts.length === 5 && method === 'GET') return json(200, this.teamBody(team))
      if (parts.length === 5 && method === 'PATCH') {
        if (this.teamPatchStatus !== null) return json(this.teamPatchStatus, {})
        const name = readString(body, 'name')
        if (name !== null) {
          if ([...this.teams.values()].some((entry) => entry.id !== teamId && entry.name === name))
            return json(422, { message: 'team already exists' })
          team.name = name
        }
        const parsed = JSON.parse(body) as { units?: unknown; permission?: unknown }
        if (Array.isArray(parsed.units))
          team.units = parsed.units.filter((unit): unit is string => typeof unit === 'string')
        if (typeof parsed.permission === 'string') team.permission = parsed.permission
        return json(200, this.teamBody(team))
      }
      if (parts[5] === 'members' && parts.length === 6 && method === 'GET') {
        const logins = [...(this.teamMembers.get(teamId) ?? [])]
        const page = Math.max(1, Number(url.searchParams.get('page') ?? '1'))
        const limit = Math.max(1, Number(url.searchParams.get('limit') ?? '30'))
        const start = (page - 1) * limit
        return json(
          200,
          logins.slice(start, start + limit).map((login) => {
            const loginName = [...this.users.entries()].find(([, name]) => name === login)?.[0]
            return loginName === undefined
              ? { login, login_name: '', source_id: 0 }
              : { login, login_name: loginName, source_id: 1 }
          }),
        )
      }
      if (parts[5] === 'members' && parts.length === 7 && method === 'PUT') {
        if (this.memberAddStatus !== null) return json(this.memberAddStatus, {})
        if (this.memberAddDelayMs > 0)
          await new Promise((resolve) => setTimeout(resolve, this.memberAddDelayMs))
        this.teamMembers.get(teamId)?.add(decodeURIComponent(parts[6] ?? ''))
        return json(204, {})
      }
      if (parts[5] === 'members' && parts.length === 7 && method === 'DELETE') {
        this.teamMembers.get(teamId)?.delete(decodeURIComponent(parts[6] ?? ''))
        return json(204, {})
      }
    }
    if (url.pathname === '/api/v1/admin/users' && method === 'GET') {
      const loginName = url.searchParams.get('login_name') ?? ''
      const username = this.users.get(loginName)
      return json(200, username ? [{ login: username, source_id: 1 }] : [])
    }
    if (url.pathname === `/api/v1/orgs/${this.org}/repos` && method === 'POST') {
      const name = readString(body, 'name')
      if (name === null) return json(422, {})
      if (this.createRepoStatus !== null) return json(this.createRepoStatus, {})
      if ([...this.repos.values()].some((repo) => repo.name === name))
        return json(409, { message: 'The repository with the same name already exists.' })
      const repo = this.createRepo(name)
      return json(201, this.repoBody(repo))
    }
    if (url.pathname.startsWith('/api/v1/repositories/') && method === 'GET') {
      const id = Number(url.pathname.split('/')[4])
      const repo = this.repos.get(id)
      return repo ? json(200, this.repoBody(repo)) : json(404, {})
    }
    if (url.pathname.startsWith('/api/v1/repos/')) {
      const parts = url.pathname.split('/')
      const requested = decodeURIComponent(parts[5] ?? '')
      if (parts.length === 6 && method === 'GET' && this.nameGetMisses > 0) {
        this.nameGetMisses -= 1
        return json(404, {})
      }
      if (parts.length === 6 && method === 'GET') {
        const redirect = this.nameRedirects.get(requested)
        if (redirect)
          return new Response(null, {
            status: 301,
            headers: { location: `/api/v1/repos/${parts[4]}/${redirect}` },
          })
      }
      const repo = [...this.repos.values()].find((entry) => entry.name === requested)
      if (!repo) return json(404, {})
      if (parts.length === 6 && method === 'GET') return json(200, this.repoBody(repo))
      if (parts.length === 6 && method === 'PATCH') {
        const parsed = JSON.parse(body) as { archived?: unknown }
        if (parsed.archived === true) {
          repo.archived = true
          return json(200, this.repoBody(repo))
        }
        const name = readString(body, 'name')
        if (name === null) return json(422, {})
        if ([...this.repos.values()].some((entry) => entry.id !== repo.id && entry.name === name))
          return json(409, { message: 'conflict' })
        repo.name = name
        return json(200, this.repoBody(repo))
      }
      if (parts[6] === 'push_mirrors' && parts.length === 7 && method === 'GET') {
        if (this.pushMirrorListDelayMs > 0)
          await new Promise((resolve) => setTimeout(resolve, this.pushMirrorListDelayMs))
        if (this.pushMirrorListStatus !== null) return json(this.pushMirrorListStatus, {})
        return json(
          200,
          (this.pushMirrors.get(repo.id) ?? []).map((mirror) => this.pushMirrorBody(mirror)),
        )
      }
      if (parts[6] === 'push_mirrors' && parts.length === 7 && method === 'POST') {
        if (this.pushMirrorCreateStatus !== null)
          return json(this.pushMirrorCreateStatus, {
            // Gitea 对 ALLOW_LOCALNETWORKS 拒绝的内网目标返回 401 Permission denied。
            message: this.pushMirrorCreateStatus === 401 ? 'Permission denied' : 'create rejected',
          })
        const parsed = JSON.parse(body || '{}') as Record<string, unknown>
        if (typeof parsed.remote_address !== 'string') return json(422, { message: 'invalid' })
        const mirror = this.addPushMirror(repo, {
          remoteAddress: parsed.remote_address,
          remoteUsername: typeof parsed.remote_username === 'string' ? parsed.remote_username : '',
          remotePassword: typeof parsed.remote_password === 'string' ? parsed.remote_password : '',
          interval: typeof parsed.interval === 'string' ? parsed.interval : '8h0m0s',
          syncOnCommit: parsed.sync_on_commit === true,
        })
        return json(201, this.pushMirrorBody(mirror))
      }
      if (parts[6] === 'push_mirrors' && parts.length === 8 && method === 'DELETE') {
        if (this.pushMirrorDeleteDelayMs > 0)
          await new Promise((resolve) => setTimeout(resolve, this.pushMirrorDeleteDelayMs))
        if (this.pushMirrorDeleteStatus !== null)
          return json(this.pushMirrorDeleteStatus, { message: 'delete rejected' })
        const remoteName = decodeURIComponent(parts[7] ?? '')
        const mirrors = this.pushMirrors.get(repo.id) ?? []
        const index = mirrors.findIndex((mirror) => mirror.remoteName === remoteName)
        if (index < 0) return json(404, {})
        mirrors.splice(index, 1)
        return json(204, {})
      }
      if (parts[6] === 'push_mirrors-sync' && parts.length === 7 && method === 'POST') {
        if (this.pushMirrorSyncDelayMs > 0)
          await new Promise((resolve) => setTimeout(resolve, this.pushMirrorSyncDelayMs))
        if (
          this.pushMirrorSyncStatus !== null &&
          this.pushMirrorSyncStatus !== 200 &&
          this.pushMirrorSyncStatus !== 422
        )
          return json(this.pushMirrorSyncStatus, { message: 'sync failed' })
        const mirrors = this.pushMirrors.get(repo.id) ?? []
        const now = new Date().toISOString()
        for (const mirror of mirrors) mirror.lastUpdate = now
        const status =
          this.pushMirrorSyncStatus ??
          (mirrors.some((mirror) => mirror.lastError !== '') ? 422 : 200)
        return json(status, status === 422 ? { message: 'push failed' } : {})
      }
      if (parts[6] === 'contents' && parts[7] === 'README.md' && method === 'POST') {
        if (repo.empty) {
          repo.empty = false
          const branch = readString(body, 'branch')
          if (branch !== null) repo.defaultBranch = branch
        }
        return json(201, { content: { name: 'README.md' } })
      }
      if (parts[6] === 'teams' && method === 'GET') {
        const attached = [...(this.repoTeams.get(repo.id) ?? [])]
        const teams = [this.teams.get(1), ...attached.map((id) => this.teams.get(id))]
        return json(
          200,
          teams.filter(Boolean).map((team) => this.teamBody(team!)),
        )
      }
      if (parts[6] === 'collaborators' && method === 'GET' && parts.length === 8) {
        const login = decodeURIComponent(parts[7] ?? '')
        const found = (this.collaborators.get(repo.id) ?? []).find(
          (entry) =>
            typeof entry === 'object' &&
            entry !== null &&
            'login' in entry &&
            entry.login === login,
        ) as { permission?: string } | undefined
        if (!found) return json(404, {})
        return json(200, { permission: found.permission ?? 'read' })
      }
      if (parts[6] === 'collaborators' && method === 'GET')
        return json(200, this.collaborators.get(repo.id) ?? [])
      if (parts[6] === 'collaborators' && (method === 'PUT' || method === 'DELETE')) {
        const login = decodeURIComponent(parts[7] ?? '')
        const list = (this.collaborators.get(repo.id) ?? []) as Array<Record<string, unknown>>
        if (method === 'DELETE') {
          this.collaborators.set(
            repo.id,
            list.filter((entry) => entry.login !== login),
          )
          return json(204, {})
        }
        const permission = readString(body, 'permission') ?? 'read'
        const index = list.findIndex((entry) => entry.login === login)
        if (index >= 0) list[index] = { ...list[index], login, permission }
        else list.push({ login, permission })
        this.collaborators.set(repo.id, list)
        return json(204, {})
      }
      if (parts[6] === 'hooks' && method === 'GET') return json(200, this.hooks.get(repo.id) ?? [])
      if (parts[6] === 'keys' && method === 'GET') return json(200, this.keys.get(repo.id) ?? [])
    }
    if (url.pathname.startsWith('/api/v1/teams/') && url.pathname.includes('/repos/')) {
      const parts = url.pathname.split('/')
      const teamId = Number(parts[4])
      const repo = [...this.repos.values()].find(
        (entry) => entry.name === decodeURIComponent(parts[7] ?? ''),
      )
      if (!repo) return json(404, {})
      if (method === 'PUT') {
        this.repoTeams.get(repo.id)?.add(teamId)
        return json(204, {})
      }
      if (method === 'DELETE') {
        this.repoTeams.get(repo.id)?.delete(teamId)
        return json(204, {})
      }
    }
    return json(404, { message: 'not found' })
  }

  private teamBody(team: FakeTeam): Record<string, unknown> {
    return {
      id: team.id,
      name: team.name,
      includes_all_repositories: team.includesAllRepositories,
      permission: team.permission,
      units: team.units,
      units_map: Object.fromEntries(team.units.map((unit) => [unit, 'write'])),
    }
  }

  private pushMirrorBody(mirror: FakeGiteaPushMirror): Record<string, unknown> {
    // Gitea 只回显 remote_name / remote_address / interval / sync_on_commit / last_*；
    // username / token 永不回显（艺爪也不存）。
    return {
      remote_name: mirror.remoteName,
      remote_address: mirror.remoteAddress,
      interval: mirror.interval,
      sync_on_commit: mirror.syncOnCommit,
      last_update: mirror.lastUpdate,
      last_error: mirror.lastError,
    }
  }

  private repoBody(repo: FakeGiteaRepo): Record<string, unknown> {
    return {
      id: repo.id,
      name: repo.name,
      owner: { login: repo.ownerLogin },
      default_branch: repo.defaultBranch,
      empty: repo.empty,
      mirror: repo.mirror,
      archived: repo.archived,
    }
  }
}

function json(status: number, body: unknown): Response {
  const empty = status === 204 || status === 205 || status === 304 || body === undefined
  return new Response(empty ? null : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function readString(body: string, key: string): string | null {
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    return typeof parsed[key] === 'string' ? String(parsed[key]) : null
  } catch {
    return null
  }
}
