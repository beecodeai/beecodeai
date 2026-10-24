import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TEAM_ID, MINE_TEAM_ID, useTeamStore } from '@/services/team-store'

const { listMock } = vi.hoisted(() => ({ listMock: vi.fn() }))

vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ team: { list: listMock } }),
}))

describe('team-store 虚拟团队 active 保持', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    listMock.mockResolvedValue({
      items: [
        {
          id: 7,
          name: '真实团队',
          ownerUserId: 1,
          repoCount: 0,
          openTaskCount: 0,
          canGovern: true,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
  })

  it('拉取团队列表后「我的」不被重置为全部任务', async () => {
    useTeamStore.setState({ teams: [], activeTeamId: MINE_TEAM_ID, loading: false, error: null })
    await useTeamStore.getState().fetchTeams()
    expect(useTeamStore.getState().activeTeamId).toBe(MINE_TEAM_ID)
  })

  it('「全部任务」保持默认', async () => {
    useTeamStore.setState({ teams: [], activeTeamId: DEFAULT_TEAM_ID, loading: false, error: null })
    await useTeamStore.getState().fetchTeams()
    expect(useTeamStore.getState().activeTeamId).toBe(DEFAULT_TEAM_ID)
  })

  it('已删除的真实团队回落到全部任务', async () => {
    useTeamStore.setState({ teams: [], activeTeamId: 99, loading: false, error: null })
    await useTeamStore.getState().fetchTeams()
    expect(useTeamStore.getState().activeTeamId).toBe(DEFAULT_TEAM_ID)
  })
})
