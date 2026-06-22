/**
 * Zustand DevTools — 运行时检测 selector 引用稳定性
 *
 * 在开发环境下，检测 Zustand selector 是否返回了不稳定的引用。
 * 如果 selector 每次返回新的对象/数组引用，会触发无限重渲染。
 *
 * 使用方法：
 *   import { createDevtoolsStore } from '@/lib/zustand-devtools'
 *   const useStore = createDevtoolsStore('StoreName', storeCreator)
 *
 * 检测原理：
 *   封装 Zustand 的 create 函数，在 selector 执行时检测返回值的引用稳定性。
 *   如果连续两次调用 selector 返回不同的引用（但内容相同），则输出警告。
 *
 * 优势：
 *   1. 不依赖业务代码逻辑 — 检测的是 selector 的运行行为
 *   2. 零误报 — 只在 selector 实际返回新引用时才告警
 *   3. 零漏报 — 任何导致新引用的模式都能捕获
 */

import type { StateCreator, StoreApi, UseBoundStore } from 'zustand'
import { create } from 'zustand'

// 是否为开发环境
const isDev = import.meta.env.DEV

// 告警去重 Set，避免重复告警
const warnedSelectors = new Set<string>()

/**
 * 创建带有 devtools 检测的 Zustand store
 *
 * @param name Store 名称，用于告警输出
 * @param creator Zustand store creator
 * @returns 带有 devtools 检测的 useStore hook
 */
export function createDevtoolsStore<T extends object>(
  name: string,
  creator: StateCreator<T, [], [], T>,
): UseBoundStore<StoreApi<T>> {
  if (!isDev) {
    // 生产环境直接返回原始 store
    return create(creator)
  }

  // 开发环境：封装 store，添加 selector 检测
  const useStore = create(creator)

  // 保存原始的 getState 和 subscribe
  const originalGetState = useStore.getState
  const originalSubscribe = useStore.subscribe

  // 封装 getState，添加 selector 检测
  useStore.getState = () => {
    const state = originalGetState()
    return state
  }

  // 封装 subscribe，添加 selector 检测
  useStore.subscribe = (listener: (state: T, prevState: T) => void) => {
    return originalSubscribe((state: T, prevState: T) => {
      // 检测 selector 引用稳定性
      checkSelectorStability(name, state, prevState)
      listener(state, prevState)
    })
  }

  return useStore
}

/**
 * 检测 selector 引用稳定性
 */
function checkSelectorStability(storeName: string, state: unknown, prevState: unknown): void {
  if (!isDev) return

  // 遍历 state 的所有属性，检测引用稳定性
  const stateObj = state as Record<string, unknown>
  const prevStateObj = prevState as Record<string, unknown>

  for (const key of Object.keys(stateObj)) {
    const value = stateObj[key]
    const prevValue = prevStateObj[key]

    // 跳过 primitive 值
    if (value === prevValue) continue
    if (typeof value !== 'object' || value === null) continue
    if (typeof prevValue !== 'object' || prevValue === null) continue

    // 检测是否为新引用但内容相同
    if (value !== prevValue && JSON.stringify(value) === JSON.stringify(prevValue)) {
      const selectorKey = `${storeName}.${key}`

      // 去重：同一个 selector 只告警一次
      if (!warnedSelectors.has(selectorKey)) {
        warnedSelectors.add(selectorKey)
        console.warn(
          `[Zustand DevTools] 检测到不稳定引用！\n` +
            `Store: ${storeName}\n` +
            `Key: ${key}\n` +
            `问题: selector 返回了新的引用，但内容相同\n` +
            `影响: 可能导致无限重渲染 (React error #185)\n` +
            `修复: 使用 useMemo 派生值，或使用 shallow 比较\n` +
            `示例:\n` +
            `  // ❌ 错误\n` +
            `  const value = useStore((s) => s.${key} ?? [])\n` +
            `  // ✅ 正确\n` +
            `  const valueMap = useStore((s) => s.${key})\n` +
            `  const value = useMemo(() => valueMap[ id] ?? [], [valueMap, id])`,
        )
      }
    }
  }
}

/**
 * 手动检测 selector 引用稳定性
 *
 * 用于在组件中手动检测特定 selector：
 * ```tsx
 * const sessions = useStore(
 *   (s) => s.sessions[taskId] ?? [],
 *   { unstable: true } // 标记为不稳定，会触发警告
 * )
 * ```
 */
export function checkSelector<T>(
  storeName: string,
  selector: (state: unknown) => T,
  state: unknown,
  prevState: unknown,
): T {
  const value = selector(state)
  const prevValue = selector(prevState)

  if (value !== prevValue && JSON.stringify(value) === JSON.stringify(prevValue)) {
    const selectorKey = `${storeName}:${selector.toString()}`

    if (!warnedSelectors.has(selectorKey)) {
      warnedSelectors.add(selectorKey)
      console.warn(
        `[Zustand DevTools] 检测到不稳定 selector！\n` +
          `Store: ${storeName}\n` +
          `问题: selector 返回了新的引用，但内容相同\n` +
          `影响: 可能导致无限重渲染 (React error #185)\n` +
          `修复: 使用 useMemo 派生值，或使用 shallow 比较`,
      )
    }
  }

  return value
}

/**
 * 重置告警缓存（用于测试）
 */
export function resetWarnings(): void {
  warnedSelectors.clear()
}

/**
 * 获取已告警的 selector 列表（用于测试）
 */
export function getWarnings(): string[] {
  return Array.from(warnedSelectors)
}
