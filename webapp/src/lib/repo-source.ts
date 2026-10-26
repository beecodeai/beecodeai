import { isGitLike, type RepoType } from './schemas/repos-api'

/**
 * 代码库行来源文案、搜索匹配与置顶排序（列表 / 选择器共用）。
 *
 * 行副行：git = 归一后的完整地址（host/组织/仓库）；local_path = 实际本地路径。归一规则：去协议/去 git@ 与 .git/去尾斜杠、scp 冒号转斜杠、
 * host 小写（路径保留原样）。
 */

export interface RepoSourceRepo {
  name?: string
  repoType: RepoType
  gitUrl: string | null
  localPath: string | null
  /** 内置 Git：Gitea 仓库真实名；null = 还没建出仓库。 */
  giteaRepoName?: string | null
  /** 内置 Git：最近一次 Gitea 同步失败；null/缺省 = 无失败。 */
  giteaSyncError?: string | null
}

export interface RepoSortable extends RepoSourceRepo {
  id: number
  name: string
  pinnedAt?: number | null
}

/** 选择器/列表可接受的最小代码库投影（RepoConfig、RepoListResponse 均满足）。 */
export interface RepoListItem extends RepoSortable {
  description?: string | null
}

const repoNameCollator = new Intl.Collator(undefined, { sensitivity: 'base' })

/** 任务选库可用性：内置 Git 只有 gitUrl 非空（已建出 Gitea 仓库）才可选。 */
export function isRepoSelectable(repo: Pick<RepoSourceRepo, 'repoType' | 'gitUrl'>): boolean {
  return !(repo.repoType === 'builtin_gitea' && repo.gitUrl === null)
}

/** 取用于展示/搜索的代码库来源：完整 Git 地址 / 实际本地路径。 */
export function repoSourceLabel(repo: RepoSourceRepo): string {
  if (repo.repoType === 'empty') return '无代码来源'
  if (repo.repoType === 'builtin_gitea' && repo.gitUrl === null) {
    // 建过仓库后来丢失 / 状态不符：与「从未建出来」分开，下一步是去详情处理。
    if (repo.giteaRepoName) return 'Gitea 仓库不可用'
    return repo.giteaSyncError ? '创建失败' : '创建中'
  }
  if (isGitLike(repo.repoType)) return normalizeGitUrl(repo.gitUrl) || '未配置 Git 地址'
  const path = repo.localPath?.trim()
  return path ? path : '本地路径'
}

/** 归一 Git 地址：去协议/用户/.git/尾斜杠，scp 冒号转斜杠，host 小写。 */
export function normalizeGitUrl(gitUrl: string | null | undefined): string {
  if (!gitUrl) return ''
  let value = gitUrl.trim()
  if (value === '') return ''
  value = value.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, '') // 去 scheme
  value = value.replace(/^[^@/]+@/, '') // 去 git@ / user@
  value = value.replace(/\.git$/, '')
  value = value.replace(/\/+$/, '')
  const slash = value.indexOf('/')
  const colon = value.indexOf(':')
  // scp 形式 host:path（冒号出现在路径首个斜杠之前）转成 host/path
  if (colon !== -1 && (slash === -1 || colon < slash)) {
    value = `${value.slice(0, colon)}/${value.slice(colon + 1)}`
  }
  const firstSlash = value.indexOf('/')
  const host = (firstSlash === -1 ? value : value.slice(0, firstSlash)).toLowerCase()
  const rest = firstSlash === -1 ? '' : value.slice(firstSlash)
  return host + rest
}

/** 搜索匹配：名称 / Git 地址 / 本地路径，大小写不敏感。 */
export function repoMatchesQuery(repo: RepoSourceRepo, query: string): boolean {
  const keyword = query.trim().toLowerCase()
  if (keyword === '') return true
  const haystack = [repo.name ?? '', normalizeGitUrl(repo.gitUrl), repo.localPath ?? '']
    .join('\n')
    .toLowerCase()
  return haystack.includes(keyword)
}

/** 置顶优先（pinnedAt 降序）→ 名称；未置顶按名称。 */
export function sortReposByPinned<T extends RepoSortable>(repos: T[]): T[] {
  return [...repos].sort((a, b) => {
    const aPinned = a.pinnedAt ?? null
    const bPinned = b.pinnedAt ?? null
    if ((aPinned === null) !== (bPinned === null)) return aPinned === null ? 1 : -1
    if (aPinned !== null && bPinned !== null && aPinned !== bPinned) return bPinned - aPinned
    return repoNameCollator.compare(a.name, b.name) || a.id - b.id
  })
}
