import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useRepoStore } from '@/services/repo-store.js'
import { useTeamStore } from '@/services/team-store.js'

const client = vi.hoisted(() => ({
  repo: { list: vi.fn() },
  team: { list: vi.fn() },
}))

vi.mock('@/services/agent-client', () => ({ getClient: () => client }))

describe('repo/team store loaded', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useRepoStore.setState({ repos: [], loading: false, loaded: false, error: null })
    useTeamStore.setState({ teams: [], loading: false, loaded: false, error: null })
  })

  it('代码库首次拉取成功后 loaded=true', async () => {
    client.repo.list.mockResolvedValue([])
    await useRepoStore.getState().fetchRepos()
    expect(useRepoStore.getState().loaded).toBe(true)
  })

  it('代码库首次拉取失败后 loaded=true（失败也算首屏结束）', async () => {
    client.repo.list.mockRejectedValue(new Error('network'))
    await useRepoStore.getState().fetchRepos()
    expect(useRepoStore.getState().loaded).toBe(true)
    expect(useRepoStore.getState().error).toBeTruthy()
  })

  it('团队首次拉取成功后 loaded=true', async () => {
    client.team.list.mockResolvedValue({ items: [] })
    await useTeamStore.getState().fetchTeams()
    expect(useTeamStore.getState().loaded).toBe(true)
  })

  it('团队首次拉取失败后 loaded=true', async () => {
    client.team.list.mockRejectedValue(new Error('network'))
    await useTeamStore.getState().fetchTeams()
    expect(useTeamStore.getState().loaded).toBe(true)
    expect(useTeamStore.getState().error).toBeTruthy()
  })
})
