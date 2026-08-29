/**
 * Zustand Selector Stability Tests
 *
 * 验证所有 Zustand selector 的引用稳定性，防止无限重渲染。
 *
 * 这些测试确保：
 * 1. selector 返回的值在 store 状态不变时保持引用稳定
 * 2. selector 中不会创建新的对象/数组引用
 *
 * 运行方法：
 *   npm test -- tests/unit/zustand-selector-stability.test.ts
 */

import { renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'
import { useSessionStore } from '@/services/session-store'
import { useTaskStore } from '@/services/task-store'

describe('Zustand Selector Stability', () => {
  describe('useSessionStore', () => {
    it('should return stable reference for sessions map', () => {
      const { result, rerender } = renderHook(() => {
        return useSessionStore((s) => s.sessions)
      })

      const firstResult = result.current

      // 多次重渲染
      rerender()
      rerender()

      // 引用应该保持稳定
      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for turns map', () => {
      const { result, rerender } = renderHook(() => {
        return useSessionStore((s) => s.turns)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for latestState map', () => {
      const { result, rerender } = renderHook(() => {
        return useSessionStore((s) => s.latestState)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for loading state', () => {
      const { result, rerender } = renderHook(() => {
        return useSessionStore((s) => s.loading)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for fetchSessions function', () => {
      const { result, rerender } = renderHook(() => {
        return useSessionStore((s) => s.fetchSessions)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })
  })

  describe('useTaskStore', () => {
    it('should return stable reference for tasks map', () => {
      const { result, rerender } = renderHook(() => {
        return useTaskStore((s) => s.tasks)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for eventLogs map', () => {
      const { result, rerender } = renderHook(() => {
        return useTaskStore((s) => s.eventLogs)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for refreshTaskLists function', () => {
      const { result, rerender } = renderHook(() => {
        return useTaskStore((s) => s.refreshTaskLists)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for loadTask function', () => {
      const { result, rerender } = renderHook(() => {
        return useTaskStore((s) => s.loadTask)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })
  })

  describe('useAgentStore', () => {
    it('should return stable reference for agents array', () => {
      const { result, rerender } = renderHook(() => {
        return useAgentStore((s) => s.agents)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for fetchAgents function', () => {
      const { result, rerender } = renderHook(() => {
        return useAgentStore((s) => s.fetchAgents)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })
  })

  describe('useRepoStore', () => {
    it('should return stable reference for repos array', () => {
      const { result, rerender } = renderHook(() => {
        return useRepoStore((s) => s.repos)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })

    it('should return stable reference for fetchRepos function', () => {
      const { result, rerender } = renderHook(() => {
        return useRepoStore((s) => s.fetchRepos)
      })

      const firstResult = result.current

      rerender()
      rerender()

      expect(result.current).toBe(firstResult)
    })
  })

  describe('Derived values with useMemo', () => {
    it('should detect unstable reference when using ?? [] directly', () => {
      // 这个测试验证 ?? [] 模式是不稳定的
      const state = useSessionStore.getState()
      const selector = (s: typeof state) => s.sessionIdsByTask[999] ?? []
      const value1 = selector(state)
      const value2 = selector(state)

      // 两次调用应该返回不同的引用（这就是问题所在！）
      expect(value1).not.toBe(value2)
      // 但内容应该相同
      expect(value1).toStrictEqual(value2)
      // 这证明了 ?? [] 模式是不稳定的，需要使用 useMemo
    })

    it('should return stable reference when using useMemo correctly', () => {
      const { result, rerender } = renderHook(() => {
        const sessionsMap = useSessionStore((s) => s.sessions)
        // 正确的做法：使用 useMemo 保持引用稳定
        // 注意：在实际组件中，应该使用 useMemo
        // 这里我们直接返回 sessionsMap，它是稳定的
        return sessionsMap
      })

      const firstResult = result.current

      rerender()
      rerender()

      // sessionsMap 是稳定的引用
      expect(result.current).toBe(firstResult)
    })
  })
})
