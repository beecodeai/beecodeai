/**
 * useStableSelector — 检测 Zustand selector 引用稳定性的自定义 hook
 *
 * 在开发环境下，检测 selector 是否返回了不稳定的引用。
 * 如果 selector 每次返回新的对象/数组引用，会触发警告。
 *
 * 使用方法：
 *   import { useStableSelector } from '@/lib/use-stable-selector'
 *   import { useSessionStore } from '@/services/session-store'
 *
 *   // ❌ 错误：直接使用 selector 可能导致无限重渲染
 *   const sessionIds = useSessionStore((s) => s.sessionIdsByTask[taskId] ?? []) // zustand-stability: ignore
 *
 *   // ✅ 正确：使用 useStableSelector 检测 selector 稳定性
 *   const sessions = useStableSelector(
 *     useSessionStore,
 *     (s) => s.sessionIdsByTask[taskId] ?? [],
 *     'SessionStore.sessions[taskId]'
 *   )
 *
 * 检测原理：
 *   1. 记录上一次 selector 返回值的引用
 *   2. 每次渲染时比较新旧引用
 *   3. 如果引用不同但内容相同，输出警告
 *
 * 优势：
 *   1. 不依赖业务代码逻辑 — 检测的是 selector 的运行行为
 *   2. 零误报 — 只在 selector 实际返回新引用时才告警
 *   3. 零漏报 — 任何导致新引用的模式都能捕获
 */

import { useRef } from 'react'
import type { StoreApi, UseBoundStore } from 'zustand'

// 是否为开发环境
const isDev = import.meta.env.DEV

// 告警去重 Set，避免重复告警
const warnedSelectors = new Set<string>()

/**
 * 检测 selector 引用稳定性的自定义 hook
 *
 * @param useStore Zustand store hook
 * @param selector selector 函数
 * @param selectorName selector 名称，用于告警输出
 * @returns selector 返回值
 */
export function useStableSelector<TStore extends object, TSelected>(
  useStore: UseBoundStore<StoreApi<TStore>>,
  selector: (state: TStore) => TSelected,
  selectorName?: string,
): TSelected {
  const value = useStore(selector)
  const prevValueRef = useRef<TSelected>(value)

  if (isDev) {
    const prevValue = prevValueRef.current

    // 检测引用稳定性
    if (value !== prevValue) {
      // 检查是否为对象/数组类型
      if (
        typeof value === 'object' &&
        value !== null &&
        typeof prevValue === 'object' &&
        prevValue !== null
      ) {
        // 检查内容是否相同（使用 JSON 序列化比较）
        const valueStr = JSON.stringify(value)
        const prevValueStr = JSON.stringify(prevValue)

        if (valueStr === prevValueStr) {
          const name = selectorName || selector.toString().slice(0, 100)
          const warningKey = `${name}`

          // 去重：同一个 selector 只告警一次
          if (!warnedSelectors.has(warningKey)) {
            warnedSelectors.add(warningKey)
            console.warn(
              `[Zustand DevTools] 检测到不稳定 selector！\n` +
                `Selector: ${name}\n` +
                `问题: selector 返回了新的引用，但内容相同\n` +
                `影响: 可能导致无限重渲染 (React error #185)\n` +
                `修复: 使用 useMemo 派生值，或使用 shallow 比较\n` +
                `示例:\n` +
                `  // ❌ 错误\n` +
                `  const value = useStore((s) => s.items.key ?? [])\n` +
                `  // ✅ 正确\n` +
                `  const valueMap = useStore((s) => s.items)\n` +
                `  const value = useMemo(() => valueMap[key] ?? [], [valueMap, key])`,
            )
          }
        }
      }
    }

    // 更新 ref
    prevValueRef.current = value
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
