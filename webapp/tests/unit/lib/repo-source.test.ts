import { describe, expect, it } from 'vitest'
import {
  isRepoSelectable,
  normalizeGitUrl,
  repoMatchesQuery,
  repoSourceLabel,
  sortReposByPinned,
} from '@/lib/repo-source'

const repo = (
  id: number,
  name: string,
  overrides: Partial<{
    repoType: 'git' | 'builtin_gitea' | 'local_path'
    gitUrl: string | null
    localPath: string | null
    giteaRepoName: string | null
    giteaSyncError: string | null
    pinnedAt: number | null
    archivedAt: number | null
  }> = {},
) => ({
  id,
  name,
  repoType: overrides.repoType ?? ('git' as const),
  gitUrl: 'gitUrl' in overrides ? (overrides.gitUrl ?? null) : 'git@github.com:beecodeai/x.git',
  localPath: overrides.localPath ?? null,
  giteaRepoName: overrides.giteaRepoName ?? null,
  giteaSyncError: overrides.giteaSyncError ?? null,
  pinnedAt: overrides.pinnedAt ?? null,
  archivedAt: overrides.archivedAt ?? null,
})

describe('normalizeGitUrl', () => {
  it('去协议/git@/.git/尾斜杠，scp 冒号转斜杠，host 小写', () => {
    expect(normalizeGitUrl('git@github.com:beecodeai/beecodeai.git')).toBe(
      'github.com/beecodeai/beecodeai',
    )
    expect(normalizeGitUrl('https://GitHub.com/beecodeai/repo.git')).toBe(
      'github.com/beecodeai/repo',
    )
    expect(normalizeGitUrl('ssh://git@gitlab.example.com/ops/x/')).toBe('gitlab.example.com/ops/x')
    expect(normalizeGitUrl('file:///srv/git/repo')).toBe('/srv/git/repo')
    expect(normalizeGitUrl(null)).toBe('')
  })
})

describe('repoSourceLabel', () => {
  it('git=完整地址，local_path=实际路径', () => {
    expect(repoSourceLabel(repo(1, 'a'))).toBe('github.com/beecodeai/x')
    expect(
      repoSourceLabel(repo(2, 'b', { repoType: 'local_path', localPath: '~/dev/example' })),
    ).toBe('~/dev/example')
    expect(repoSourceLabel(repo(4, 'd', { gitUrl: null }))).toBe('未配置 Git 地址')
  })

  it('builtin_gitea 按 gitUrl 显示，不落到本地路径', () => {
    expect(
      repoSourceLabel(
        repo(5, 'e', {
          repoType: 'builtin_gitea',
          gitUrl: 'https://gitea.test/beecodeai/e-5.git',
        }),
      ),
    ).toBe('gitea.test/beecodeai/e-5')
  })

  it('builtin_gitea 未建出仓库时显示创建中 / 创建失败', () => {
    expect(repoSourceLabel(repo(6, 'f', { repoType: 'builtin_gitea', gitUrl: null }))).toBe(
      '创建中',
    )
    expect(
      repoSourceLabel(
        repo(7, 'g', { repoType: 'builtin_gitea', gitUrl: null, giteaSyncError: '连接失败' }),
      ),
    ).toBe('创建失败')
  })

  it('builtin_gitea 建过但仓库不可用时显示「Gitea 仓库不可用」', () => {
    expect(
      repoSourceLabel(
        repo(8, 'h', {
          repoType: 'builtin_gitea',
          gitUrl: null,
          giteaRepoName: 'h-8',
          giteaSyncError: 'Gitea 仓库已被删除',
        }),
      ),
    ).toBe('Gitea 仓库不可用')
  })

  it('isRepoSelectable 只排除 gitUrl 为空的内置库', () => {
    expect(isRepoSelectable({ repoType: 'builtin_gitea', gitUrl: null })).toBe(false)
    expect(
      isRepoSelectable({ repoType: 'builtin_gitea', gitUrl: 'https://gitea.test/o/r.git' }),
    ).toBe(true)
    expect(isRepoSelectable({ repoType: 'git', gitUrl: null })).toBe(true)
    expect(isRepoSelectable({ repoType: 'local_path', gitUrl: null })).toBe(true)
    expect(isRepoSelectable({ repoType: 'empty', gitUrl: null })).toBe(true)
  })
})

describe('repoMatchesQuery', () => {
  it('匹配名称 / Git 地址 / 本地路径，大小写不敏感', () => {
    const git = repo(1, 'beecodeai', { gitUrl: 'git@github.com:beecodeai/beecodeai.git' })
    expect(repoMatchesQuery(git, 'BEE')).toBe(true)
    expect(repoMatchesQuery(git, 'github.com/beecodeai')).toBe(true)
    expect(repoMatchesQuery(git, 'nope')).toBe(false)
    const local = repo(2, 'edu', { repoType: 'local_path', localPath: '/srv/example' })
    expect(repoMatchesQuery(local, 'example')).toBe(true)
  })
})

describe('sortReposByPinned', () => {
  it('置顶按 pinnedAt 降序在前，其余按名称', () => {
    const input = [
      repo(1, 'beta'),
      repo(2, 'alpha', { pinnedAt: 100 }),
      repo(3, 'Gamma', { pinnedAt: 200 }),
    ]
    expect(sortReposByPinned(input).map(({ id }) => id)).toEqual([3, 2, 1])
    expect(input.map(({ id }) => id)).toEqual([1, 2, 3])
  })

  it('归档项统一排在最后，归档区内部按名称（即使它带着置顶）', () => {
    const input = [
      repo(1, 'delta', { archivedAt: 1000, pinnedAt: 999 }),
      repo(2, 'beta'),
      repo(3, 'alpha', { pinnedAt: 100 }),
      repo(4, 'gamma', { archivedAt: 2000 }),
    ]
    expect(sortReposByPinned(input).map(({ id }) => id)).toEqual([3, 2, 1, 4])
  })
})

describe('isRepoSelectable', () => {
  it('归档库不可选；内置 Gitea 未建出仓库也不可选', () => {
    expect(isRepoSelectable(repo(1, 'a'))).toBe(true)
    expect(isRepoSelectable(repo(2, 'b', { archivedAt: 123 }))).toBe(false)
    expect(isRepoSelectable(repo(3, 'c', { repoType: 'builtin_gitea', gitUrl: null }))).toBe(false)
    expect(isRepoSelectable(repo(4, 'd', { archivedAt: 5, gitUrl: null }))).toBe(false)
  })
})
