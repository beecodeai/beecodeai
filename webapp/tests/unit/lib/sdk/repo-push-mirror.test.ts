import { describe, expect, it, vi } from 'vitest'
import { RepoModule } from '@/lib/sdk/modules/repo.js'

describe('RepoModule 代码同步 contract', () => {
  it('reads push mirrors with repoId', async () => {
    const post = vi.fn().mockResolvedValue({ mirrors: [] })
    const repo = new RepoModule({ post } as never)
    await repo.pushMirrorGet({ repoId: 7 })
    expect(post).toHaveBeenCalledWith('repo/pushMirrorGet', { repoId: 7 })
  })

  it('adds a push mirror with url / username / token', async () => {
    const post = vi.fn().mockResolvedValue({ mirrors: [] })
    const repo = new RepoModule({ post } as never)
    await repo.pushMirrorAdd({
      repoId: 7,
      url: 'https://github.com/acme/backup.git',
      username: 'x-access-token',
      token: 'secret',
    })
    expect(post).toHaveBeenCalledWith('repo/pushMirrorAdd', {
      repoId: 7,
      url: 'https://github.com/acme/backup.git',
      username: 'x-access-token',
      token: 'secret',
    })
  })

  it('deletes one push mirror by remoteName', async () => {
    const post = vi.fn().mockResolvedValue({ mirrors: [] })
    const repo = new RepoModule({ post } as never)
    await repo.pushMirrorDelete({ repoId: 7, remoteName: 'remote-1' })
    expect(post).toHaveBeenCalledWith('repo/pushMirrorDelete', {
      repoId: 7,
      remoteName: 'remote-1',
    })
  })

  it('starts sync all for a repo', async () => {
    const post = vi.fn().mockResolvedValue({ started: true, queued: false })
    const repo = new RepoModule({ post } as never)
    await repo.pushMirrorSync({ repoId: 7 })
    expect(post).toHaveBeenCalledWith('repo/pushMirrorSync', { repoId: 7 })
  })
})
