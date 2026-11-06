import { describe, expect, it } from 'vitest'
import { type FirstRunInput, shouldShowOnboarding } from '@/pages/onboarding/first-run'

const base: FirstRunInput = {
  agentsLoaded: true,
  reposLoaded: true,
  computersLoaded: true,
  tasksLoading: false,
  agentCount: 0,
  openTaskCount: 0,
  closedTaskCount: 0,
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

  it('已有任务（含已关闭）不显示', () => {
    expect(shouldShowOnboarding({ ...base, openTaskCount: 1 })).toBe(false)
    expect(shouldShowOnboarding({ ...base, closedTaskCount: 3 })).toBe(false)
  })

  it('已有智能体不显示（删过助手的老用户不会被拉回首跑）', () => {
    expect(shouldShowOnboarding({ ...base, agentCount: 1 })).toBe(false)
  })
})
