/**
 * Zustand 稳定性检测测试
 *
 * 验证各种 selector 模式的稳定性，帮助开发者识别危险模式。
 *
 * 运行方法：
 *   npm test -- tests/unit/zustand-stability-detection.test.ts
 */

import { describe, expect, it } from 'vitest'
import { create } from 'zustand'

describe('Zustand Selector Stability Detection', () => {
  describe('危险模式检测', () => {
    it('检测 ?? [] 模式', () => {
      const useStore = create<{ items: Record<string, string[]> }>()(() => ({
        items: {},
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => s.items.test ?? []
      const value1 = selector(state)
      const value2 = selector(state)

      // 两次调用返回不同的引用
      expect(value1).not.toBe(value2)
      // 但内容相同
      expect(value1).toStrictEqual(value2)
      // 这是一个危险模式！
    })

    it('检测 ?? {} 模式', () => {
      const useStore = create<{ config: Record<string, object> }>()(() => ({
        config: {},
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => s.config.test ?? {}
      const value1 = selector(state)
      const value2 = selector(state)

      expect(value1).not.toBe(value2)
      expect(value1).toStrictEqual(value2)
    })

    it('检测 .filter() 模式', () => {
      const useStore = create<{ items: number[] }>()(() => ({
        items: [1, 2, 3, 4, 5],
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => s.items.filter((x) => x > 3)
      const value1 = selector(state)
      const value2 = selector(state)

      expect(value1).not.toBe(value2)
      expect(value1).toStrictEqual(value2)
    })

    it('检测 .map() 模式', () => {
      const useStore = create<{ items: { name: string }[] }>()(() => ({
        items: [{ name: 'a' }, { name: 'b' }],
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => s.items.map((x) => x.name)
      const value1 = selector(state)
      const value2 = selector(state)

      expect(value1).not.toBe(value2)
      expect(value1).toStrictEqual(value2)
    })

    it('检测 .slice() 模式', () => {
      const useStore = create<{ items: number[] }>()(() => ({
        items: [1, 2, 3, 4, 5],
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => s.items.slice(0, 3)
      const value1 = selector(state)
      const value2 = selector(state)

      expect(value1).not.toBe(value2)
      expect(value1).toStrictEqual(value2)
    })

    it('检测对象字面量模式', () => {
      const useStore = create<{ a: number; b: number }>()(() => ({
        a: 1,
        b: 2,
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => ({ a: s.a, b: s.b })
      const value1 = selector(state)
      const value2 = selector(state)

      expect(value1).not.toBe(value2)
      expect(value1).toStrictEqual(value2)
    })

    it('检测数组字面量模式', () => {
      const useStore = create<{ a: number; b: number }>()(() => ({
        a: 1,
        b: 2,
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => [s.a, s.b]
      const value1 = selector(state)
      const value2 = selector(state)

      expect(value1).not.toBe(value2)
      expect(value1).toStrictEqual(value2)
    })
  })

  describe('安全模式验证', () => {
    it('验证原始 state 选择是安全的', () => {
      const useStore = create<{ items: string[] }>()(() => ({
        items: ['a', 'b', 'c'],
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => s.items
      const value1 = selector(state)
      const value2 = selector(state)

      // 两次调用返回相同的引用
      expect(value1).toBe(value2)
      // 这是一个安全模式！
    })

    it('验证 primitive 值选择是安全的', () => {
      const useStore = create<{ loading: boolean; count: number }>()(() => ({
        loading: false,
        count: 0,
      }))

      const state = useStore.getState()

      // boolean 值
      const loadingSelector = (s: typeof state) => s.loading
      const loading1 = loadingSelector(state)
      const loading2 = loadingSelector(state)
      expect(loading1).toBe(loading2)

      // number 值
      const countSelector = (s: typeof state) => s.count
      const count1 = countSelector(state)
      const count2 = countSelector(state)
      expect(count1).toBe(count2)
    })

    it('验证 stable map 选择是安全的', () => {
      const useStore = create<{ items: Record<string, string[]> }>()(() => ({
        items: { test: ['a', 'b'] },
      }))

      const state = useStore.getState()
      const selector = (s: typeof state) => s.items
      const value1 = selector(state)
      const value2 = selector(state)

      // 两次调用返回相同的引用
      expect(value1).toBe(value2)
      // 这是一个安全模式！
    })
  })

  describe('正确写法示例', () => {
    it('使用 useMemo 派生值', () => {
      const useStore = create<{ items: Record<string, string[]> }>()(() => ({
        items: {},
      }))

      // 模拟组件中的正确写法
      // 在实际组件中，应该使用 useMemo
      // const itemsMap = useStore.getState().items
      // const value = useMemo(() => itemsMap[key] ?? [], [itemsMap, key])

      // 这里我们验证 itemsMap 是稳定的
      const state = useStore.getState()
      const selector = (s: typeof state) => s.items
      const value1 = selector(state)
      const value2 = selector(state)

      expect(value1).toBe(value2)
    })

    it('使用 shallow 比较', () => {
      const useStore = create<{ a: number; b: number }>()(() => ({
        a: 1,
        b: 2,
      }))

      // 在实际组件中，应该使用 shallow 比较
      // import { shallow } from 'zustand/shallow'
      // const { a, b } = useStore((s) => ({ a: s.a, b: s.b }), shallow)

      // 这里我们验证 shallow 比较的效果
      const state = useStore.getState()
      const selector = (s: typeof state) => ({ a: s.a, b: s.b })
      const value1 = selector(state)
      const value2 = selector(state)

      // 虽然引用不同，但内容相同
      expect(value1).not.toBe(value2)
      expect(value1).toStrictEqual(value2)

      // 使用 shallow 比较可以安全使用
    })
  })
})
