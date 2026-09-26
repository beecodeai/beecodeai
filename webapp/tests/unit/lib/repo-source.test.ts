import { describe, expect, it } from 'vitest'
import {
  normalizeGitUrl,
  repoMatchesQuery,
  repoSourceLabel,
  sortReposByPinned,
} from '@/lib/repo-source'

const repo = (
  id: number,
  name: string,
  overrides: Partial<{
    repoType: 'git' | 'local_path' | 'empty'
    gitUrl: string | null
    localPath: string | null
    pinnedAt: number | null
  }> = {},
) => ({
  id,
  name,
  repoType: overrides.repoType ?? ('git' as const),
  gitUrl: 'gitUrl' in overrides ? (overrides.gitUrl ?? null) : 'git@github.com:beecodeai/x.git',
  localPath: overrides.localPath ?? null,
  pinnedAt: overrides.pinnedAt ?? null,
})

describe('normalizeGitUrl', () => {
  it('去协议/git@/.git/尾斜杠，scp 冒号转斜杠，host 小写', () => {
    expect(normalizeGitUrl('git@github.com:beecodeai/beecodeai.git')).toBe(
      'github.com/beecodeai/beecodeai',
    )
    expect(normalizeGitUrl('https://GitHub.com/beecodeai/repo.git')).toBe('github.com/beecodeai/repo')
    expect(normalizeGitUrl('ssh://git@gitlab.example.com/ops/x/')).toBe(
      'gitlab.example.com/ops/x',
    )
    expect(normalizeGitUrl('file:///srv/git/repo')).toBe('/srv/git/repo')
    expect(normalizeGitUrl(null)).toBe('')
  })
})

describe('repoSourceLabel', () => {
  it('git=完整地址，local_path=实际路径，empty=临时目录', () => {
    expect(repoSourceLabel(repo(1, 'a'))).toBe('github.com/beecodeai/x')
    expect(
      repoSourceLabel(repo(2, 'b', { repoType: 'local_path', localPath: '~/dev/example' })),
    ).toBe('~/dev/example')
    expect(repoSourceLabel(repo(3, 'c', { repoType: 'empty' }))).toBe('临时目录')
    expect(repoSourceLabel(repo(4, 'd', { gitUrl: null }))).toBe('未配置 Git 地址')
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
})
