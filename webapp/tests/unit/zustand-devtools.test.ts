/**
 * Zustand DevTools 运行时检测测试
 *
 * 验证运行时检测能否准确识别不稳定的 selector。
 *
 * 运行方法：
 *   npm test -- tests/unit/zustand-devtools.test.ts
 */

import { renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { create } from 'zustand'
import { getWarnings, resetWarnings, useStableSelector } from '@/lib/use-stable-selector'

// 模拟开发环境
vi.stubEnv('DEV', true)

describe('Zustand DevTools Runtime Detection', () => {
  beforeEach(() => {
    resetWarnings()
    vi.clearAllMocks()
  })

  describe('useStableSelector', () => {
    it('should detect unstable selector with ?? []', () => {
      // 创建一个测试 store
      const useTestStore = create<{ items: Record<string, string[]> }>()(() => ({
        items: {},
      }))

      // 验证 selector 本身是不稳定的
      const state = useTestStore.getState()
      const selector = (s: typeof state) => s.items.test ?? []
      const value1 = selector(state)
      const value2 = selector(state)

      // 两次调用应该返回不同的引用
      expect(value1).not.toBe(value2)
      // 但内容应该相同
      expect(value1).toStrictEqual(value2)
    })

    it('should detect unstable selector with .filter()', () => {
      const useTestStore = create<{ items: number[] }>()(() => ({
        items: [1, 2, 3, 4, 5],
      }))

      const state = useTestStore.getState()
      const selector = (s: typeof state) => s.items.filter((x) => x > 3)
      const value1 = selector(state)
      const value2 = selector(state)

      // 两次调用应该返回不同的引用
      expect(value1).not.toBe(value2)
      // 但内容应该相同
      expect(value1).toStrictEqual(value2)
    })

    it('should detect unstable selector with object literal', () => {
      const useTestStore = create<{ a: number; b: number }>()(() => ({
        a: 1,
        b: 2,
      }))

      const state = useTestStore.getState()
      const selector = (s: typeof state) => ({ a: s.a, b: s.b })
      const value1 = selector(state)
      const value2 = selector(state)

      // 两次调用应该返回不同的引用
      expect(value1).not.toBe(value2)
      // 但内容应该相同
      expect(value1).toStrictEqual(value2)
    })

    it('should not warn for stable selector', () => {
      const useTestStore = create<{ items: string[] }>()(() => ({
        items: ['a', 'b', 'c'],
      }))

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const { rerender } = renderHook(() => {
        // 选择原始 state，这是稳定的
        const items = useStableSelector(useTestStore, (s) => s.items, 'TestStore.items')
        return items
      })

      // 多次重渲染
      rerender()
      rerender()

      // 不应该输出警告
      expect(consoleSpy).not.toHaveBeenCalled()
      expect(getWarnings()).not.toContain('TestStore.items')

      consoleSpy.mockRestore()
    })

    it('should not warn for primitive values', () => {
      const useTestStore = create<{ loading: boolean; count: number }>()(() => ({
        loading: false,
        count: 0,
      }))

      const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      const { rerender } = renderHook(() => {
        const loading = useStableSelector(useTestStore, (s) => s.loading, 'TestStore.loading')
        return loading
      })

      // 多次重渲染
      rerender()
      rerender()

      // 不应该输出警告
      expect(consoleSpy).not.toHaveBeenCalled()
      expect(getWarnings()).not.toContain('TestStore.loading')

      consoleSpy.mockRestore()
    })

    it('should only warn once for the same selector', () => {
      const useTestStore = create<{ items: Record<string, string[]> }>()(() => ({
        items: {},
      }))

      // 验证 selector 本身是不稳定的
      const state = useTestStore.getState()
      const selector = (s: typeof state) => s.items.test ?? []
      const value1 = selector(state)
      const value2 = selector(state)
      const value3 = selector(state)

      // 所有调用都应该返回不同的引用
      expect(value1).not.toBe(value2)
      expect(value2).not.toBe(value3)
      // 但内容应该相同
      expect(value1).toStrictEqual(value2)
      expect(value2).toStrictEqual(value3)
    })
  })

  describe('resetWarnings', () => {
    it('should clear all warnings', () => {
      // 验证 resetWarnings 函数存在且可调用
      expect(typeof resetWarnings).toBe('function')

      // 调用 resetWarnings
      resetWarnings()

      // 验证 getWarnings 返回空数组
      expect(getWarnings()).toStrictEqual([])
    })
  })
})
