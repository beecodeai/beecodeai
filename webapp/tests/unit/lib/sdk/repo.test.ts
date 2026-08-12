import { describe, expect, it, vi } from 'vitest'
import { RepoModule } from '@/lib/sdk/modules/repo.js'

describe('RepoModule Computer ownership contract', () => {
  it('creates a global Git Repo without placement', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'git-repo' })
    const repo = new RepoModule({ post } as never)
    await repo.create({ id: 'git-repo', repo_type: 'git', git_url: 'git@example/repo.git' })
    expect(post).toHaveBeenCalledWith('repo/create', {
      id: 'git-repo',
      repo_type: 'git',
      git_url: 'git@example/repo.git',
    })
  })

  it('creates local_path Repo with an explicit Computer', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'local-repo' })
    const repo = new RepoModule({ post } as never)
    await repo.create({
      id: 'local-repo',
      repo_type: 'local_path',
      computer_id: 'computer-a',
      local_path: '/srv/repo',
    })
    expect(post).toHaveBeenCalledWith('repo/create', {
      id: 'local-repo',
      repo_type: 'local_path',
      computer_id: 'computer-a',
      local_path: '/srv/repo',
    })
  })

  it('updates mutable Repo fields without placement or type', async () => {
    const post = vi.fn().mockResolvedValue({ id: 'local-repo' })
    const repo = new RepoModule({ post } as never)
    await repo.update({ id: 'local-repo', description: 'updated', local_path: '/srv/new' })
    expect(post).toHaveBeenCalledWith('repo/update', {
      id: 'local-repo',
      description: 'updated',
      local_path: '/srv/new',
    })
  })
})
