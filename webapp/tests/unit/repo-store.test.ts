import { describe, expect, it } from 'vitest'
import { type RepoConfig, sortRepos } from '@/services/repo-store'

function repo(id: number, name: string, pinnedAt: number | null = null): RepoConfig {
  return {
    id,
    teamId: 1,
    teamName: 'team',
    name,
    repoType: 'git',
    computerId: null,
    gitUrl: 'https://example.test/repo.git',
    branch: 'main',
    description: null,
    subdirectory: null,
    localPath: null,
    allowInitScript: false,
    initSh: null,
    workdirCacheJson: null,
    initSource: 'repo_file',
    workdirCacheSource: 'repo_file',
    canManage: false,
    canGovern: false,
    pinnedAt,
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  }
}

describe('sortRepos', () => {
  it('sorts pinned first, then case-insensitively by name with id tie-breaker', () => {
    const input = [repo(3, 'beta'), repo(2, 'Alpha'), repo(1, 'alpha', 10)]
    expect(sortRepos(input).map(({ id }) => id)).toEqual([1, 2, 3])
    expect(input.map(({ id }) => id)).toEqual([3, 2, 1])
  })
})
