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

  it('creates an empty Repo without a code source', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'empty-repo' })
    const repo = new RepoModule({ post } as never)
    await repo.create({ id: 'empty-repo', repoType: 'empty' })
    expect(post).toHaveBeenCalledWith('repo/create', {
      id: 'empty-repo',
      repoType: 'empty',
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
