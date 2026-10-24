import { describe, expect, it, vi } from 'vitest'
import { RepoModule } from '@/lib/sdk/modules/repo.js'

describe('RepoModule Computer ownership contract', () => {
  it('creates a global Git Repo without placement', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'git-repo' })
    const repo = new RepoModule({ post } as never)
    await repo.create({ id: 'git-repo', repoType: 'git', gitUrl: 'git@example/repo.git' })
    expect(post).toHaveBeenCalledWith('repo/create', {
      id: 'git-repo',
      repoType: 'git',
      gitUrl: 'git@example/repo.git',
    })
  })

  it('creates localPath Repo with an explicit Computer', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'local-repo' })
    const repo = new RepoModule({ post } as never)
    await repo.create({
      id: 'local-repo',
      repoType: 'local_path',
      computerId: 'computer-a',
      localPath: '/srv/repo',
    })
    expect(post).toHaveBeenCalledWith('repo/create', {
      id: 'local-repo',
      repoType: 'local_path',
      computerId: 'computer-a',
      localPath: '/srv/repo',
    })
  })

  it('creates a local_path Repo with its computer and path', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'local-repo-2' })
    const repo = new RepoModule({ post } as never)
    await repo.create({
      id: 'local-repo-2',
      repoType: 'local_path',
      computerId: 'computer-b',
      localPath: '/srv/repo-2',
    })
    expect(post).toHaveBeenCalledWith('repo/create', {
      id: 'local-repo-2',
      repoType: 'local_path',
      computerId: 'computer-b',
      localPath: '/srv/repo-2',
    })
  })

  it('updates mutable Repo fields without placement or type', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'local-repo' })
    const repo = new RepoModule({ post } as never)
    await repo.update({ id: 'local-repo', description: 'updated', localPath: '/srv/new' })
    expect(post).toHaveBeenCalledWith('repo/update', {
      id: 'local-repo',
      description: 'updated',
      localPath: '/srv/new',
    })
  })
})
