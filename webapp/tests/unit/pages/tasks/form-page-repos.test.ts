import { describe, expect, it } from 'vitest'
import { MAX_TILED_REPOS, resolveTiledRepos } from '@/pages/tasks/form-page'

function repo(id: number, name: string, pinnedAt: number | null = null) {
  return { id, name, repoType: 'git' as const, gitUrl: null, localPath: null, pinnedAt }
}

describe('resolveTiledRepos', () => {
  it('清单收窄为空、候选不超过上限时平铺全部并置顶优先', () => {
    const all = [repo(1, 'beta'), repo(2, 'alpha', 2), repo(3, 'gamma')]
    expect(resolveTiledRepos([], all).map((item) => item.name)).toEqual(['alpha', 'beta', 'gamma'])
  })

  it('恰好等于上限时也平铺', () => {
    const all = Array.from({ length: MAX_TILED_REPOS }, (_, i) => repo(i + 1, `r${i + 1}`))
    expect(resolveTiledRepos([], all)).toHaveLength(MAX_TILED_REPOS)
  })

  it('超过上限时保留弹层（返回空）', () => {
    const all = Array.from({ length: MAX_TILED_REPOS + 1 }, (_, i) => repo(i + 1, `r${i + 1}`))
    expect(resolveTiledRepos([], all)).toEqual([])
  })

  it('清单已收窄出候选时返回该候选', () => {
    const narrowed = [repo(1, 'beta')]
    const all = [repo(1, 'beta'), repo(2, 'alpha')]
    expect(resolveTiledRepos(narrowed, all)).toEqual(narrowed)
  })

  it('清单收窄出的候选库也置顶优先', () => {
    const narrowed = [repo(1, 'beta'), repo(2, 'alpha', 2)]
    const all = [...narrowed, repo(3, 'gamma')]
    expect(resolveTiledRepos(narrowed, all).map((item) => item.name)).toEqual(['alpha', 'beta'])
  })

  it('没有任何候选库时返回空', () => {
    expect(resolveTiledRepos([], [])).toEqual([])
  })
})
