import { describe, expect, it } from 'vitest'
import { type FirstRunInput, shouldShowOnboarding } from '@/pages/onboarding/first-run'
import { closedScopeTeamId } from '@/services/task-store'

const base: FirstRunInput = {
  agentsLoaded: true,
  reposLoaded: true,
  computersLoaded: true,
  tasksLoading: false,
  agentCount: 0,
  openTaskCount: 0,
  closedTaskCount: 0,
  closedLoaded: true,
}

describe('shouldShowOnboarding', () => {
  it('没有任务也没有智能体时显示', () => {
    expect(shouldShowOnboarding(base)).toBe(true)
  })

  it('加载中不显示（不能把还没加载完当成什么都没有）', () => {
    expect(shouldShowOnboarding({ ...base, tasksLoading: true })).toBe(false)
    expect(shouldShowOnboarding({ ...base, agentsLoaded: false })).toBe(false)
    expect(shouldShowOnboarding({ ...base, reposLoaded: false })).toBe(false)
    expect(shouldShowOnboarding({ ...base, computersLoaded: false })).toBe(false)
  })

  it('已关闭任务摘要没加载时不显示（否则「只有已关闭任务」会被误判成新人）', () => {
    expect(shouldShowOnboarding({ ...base, closedLoaded: false })).toBe(false)
  })

  it('已有任务（含已关闭）不显示', () => {
    expect(shouldShowOnboarding({ ...base, openTaskCount: 1 })).toBe(false)
    expect(shouldShowOnboarding({ ...base, closedTaskCount: 3 })).toBe(false)
  })

  it('默认团队（-1）与「我的」（-2）的 closed 范围是 null，首跑页仍会出现', () => {
    // 布局层用 scope 比较：store 里记的 closedQueryTeamId 也是 scope，null === null 才算已加载
    for (const teamId of [-1, -2]) {
      const scope = closedScopeTeamId(teamId)
      expect(scope).toBeNull()
      const closedLoadedForTeam = true && scope === closedScopeTeamId(teamId)
      expect(shouldShowOnboarding({ ...base, closedLoaded: closedLoadedForTeam })).toBe(true)
    }
    expect(closedScopeTeamId(5)).toBe(5)
  })

  it('已有智能体不显示（删过助手的老用户不会被拉回首跑）', () => {
    expect(shouldShowOnboarding({ ...base, agentCount: 1 })).toBe(false)
  })
})
