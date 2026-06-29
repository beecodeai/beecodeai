import '@testing-library/jest-dom'
import { enableMapSet } from 'immer'

// Enable Map/Set support in Immer drafts (required by AgentCoreData)
enableMapSet()

// JSDOM 没有 ResizeObserver，组件中用于测量元素高度
if (typeof globalThis.ResizeObserver === 'undefined') {
  class ResizeObserverMock {
    callback: ResizeObserverCallback
    constructor(callback: ResizeObserverCallback) {
      this.callback = callback
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {
    value: ResizeObserverMock,
    configurable: true,
    writable: true,
  })
}

// Node 22+ 启用了实验性 globalThis.localStorage，未启用 --localstorage-file 时为
// undefined，会遮蔽 jsdom 注入的 localStorage，导致测试中 localStorage.getItem 抛
// "Cannot read properties of undefined (reading 'getItem')"。
// 在 jsdom 的 localStorage 缺失时，提供一个等价的内存实现。
if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage) {
  const store = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key: string): string | null => (store.has(key) ? store.get(key)! : null),
      setItem: (key: string, value: string): void => {
        store.set(key, String(value))
      },
      removeItem: (key: string): void => {
        store.delete(key)
      },
      clear: (): void => {
        store.clear()
      },
      key: (index: number): string | null => Array.from(store.keys())[index] ?? null,
      get length(): number {
        return store.size
      },
    } satisfies Storage,
    configurable: true,
    writable: true,
  })
}
