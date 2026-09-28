import { describe, expect, it } from 'vitest'
import { type RepoConfig, sortReposByName } from '@/services/repo-store'

function repo(id: number, name: string): RepoConfig {
  return {
    id,
    name,
    repoType: 'empty',
    computerId: null,
    gitUrl: null,
    branch: 'main',
    description: null,
    subdirectory: null,
    localPath: null,
    allowInitScript: false,
    initSh: null,
    workdirCacheJson: null,
    initSource: 'repo_file',
    workdirCacheSource: 'repo_file',
    credentialIds: [],
    visibility: 'internal',
    canGovern: false,
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
  }
}

describe('sortReposByName', () => {
  it('sorts case-insensitively by name and uses id as a stable tie-breaker', () => {
    const input = [repo(3, 'beta'), repo(2, 'Alpha'), repo(1, 'alpha')]
    expect(sortReposByName(input).map(({ id }) => id)).toEqual([1, 2, 3])
    expect(input.map(({ id }) => id)).toEqual([3, 2, 1])
  })
})
