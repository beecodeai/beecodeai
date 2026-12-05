import { cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tauriMock = { value: false }
vi.mock('@/utils/platform', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/platform')>()
  return { ...actual, isTauri: () => tauriMock.value }
})

import { useCreateTaskEntry } from '@/hooks/use-create-task-entry'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'

function withViewport(width: number) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => {
      const min = /min-width:\s*(\d+)px/.exec(query)?.[1]
      return {
        matches: min != null && width >= Number(min),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      }
    }),
  })
}

function setResources(opts: { repos?: boolean; agents?: boolean } = {}) {
  useRepoStore.setState({
    repos:
      opts.repos === false
        ? []
        : [{ id: 1, teamId: 1, name: '库', repoType: 'git', gitUrl: 'x', localPath: null }],
    loading: false,
    error: null,
  })
  useAgentStore.setState({
    agents: opts.agents === false ? [] : [{ id: 11 }],
    loaded: true,
    loading: false,
    error: null,
  })
}

beforeEach(() => {
  tauriMock.value = false
  setResources()
})

afterEach(() => {
  cleanup()
})

describe('useCreateTaskEntry', () => {
  it.each([768, 1023])('浏览器 %ipx 用 Tab 入口，标题栏不再出 +', (width) => {
    withViewport(width)
    expect(renderHook(() => useCreateTaskEntry()).result.current).toEqual({
      canCreate: true,
      tabBarEntry: true,
    })
  })

  it('浏览器 1024 起改用标题栏 +，不再出 Tab 入口', () => {
    withViewport(1024)
    expect(renderHook(() => useCreateTaskEntry()).result.current).toEqual({
      canCreate: true,
      tabBarEntry: false,
    })
  })

  it('桌面壳永不渲染 Tab 栏，窄窗口也用标题栏 +', () => {
    tauriMock.value = true
    withViewport(900)
    expect(renderHook(() => useCreateTaskEntry()).result.current).toEqual({
      canCreate: true,
      tabBarEntry: false,
    })
  })

  it.each([
    ['没有可用智能体', { agents: false }],
    ['没有可用代码库', { repos: false }],
  ] as const)('%s时不可创建（两种入口同时消失）', (_label, resources) => {
    withViewport(390)
    setResources(resources)
    expect(renderHook(() => useCreateTaskEntry()).result.current).toEqual({
      canCreate: false,
      tabBarEntry: true,
    })
  })

  it('加载中数据为空时不显示入口，不闪一个点了没用的按钮', () => {
    withViewport(390)
    useRepoStore.setState({ repos: [], loading: true, error: null })
    useAgentStore.setState({ agents: [], loaded: false, loading: true, error: null })
    expect(renderHook(() => useCreateTaskEntry()).result.current.canCreate).toBe(false)
  })
})
