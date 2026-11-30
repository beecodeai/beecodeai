import '@testing-library/jest-dom'
import { enableMapSet } from 'immer'

// Enable Map/Set support in Immer drafts (required by AgentCoreData)
enableMapSet()

// JSDOM 没有 DataTransfer / DragEvent，粘贴/拖拽测试需要
if (typeof globalThis.DataTransfer === 'undefined') {
  class DataTransferMock {
    #items: Array<{ type: string; data: string | File }> = []
    get items() {
      return {
        add: (data: string | File, type?: string) => {
          this.#items.push({
            type: type ?? (data instanceof File ? data.type : 'text/plain'),
            data,
          })
        },
        get length() {
          return this.#items.length
        },
        [Symbol.iterator]: () => this.#items[Symbol.iterator](),
      } as unknown as DataTransferItemList
    }
    get files() {
      const fileItems = this.#items.filter((i) => i.data instanceof File)
      return {
        length: fileItems.length,
        item: (i: number) => (fileItems[i]?.data as File | null) ?? null,
        [Symbol.iterator]: () => fileItems.map((i) => i.data as File)[Symbol.iterator](),
      } as unknown as FileList
    }
    get types() {
      return [...new Set(this.#items.map((i) => i.type))]
    }
    getData(_type: string): string {
      return ''
    }
    setData(_type: string, _data: string): void {}
    clearData(): void {
      this.#items = []
    }
  }
  Object.defineProperty(globalThis, 'DataTransfer', {
    value: DataTransferMock,
    configurable: true,
    writable: true,
  })
}

if (typeof globalThis.DragEvent === 'undefined' && typeof globalThis.MouseEvent !== 'undefined') {
  class DragEventMock extends MouseEvent {
    declare dataTransfer: DataTransfer | null
    constructor(type: string, init?: DragEventInit) {
      super(type, init)
      this.dataTransfer = init?.dataTransfer ?? null
    }
  }
  Object.defineProperty(globalThis, 'DragEvent', {
    value: DragEventMock,
    configurable: true,
    writable: true,
  })
}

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

// jsdom 不实现 document.elementFromPoint，而 TipTap Placeholder 的视口追踪会经
// ProseMirror 的 posAtCoords → elementFromPoint。补一个空实现让其降级，不影响断言。
if (typeof document !== 'undefined' && typeof document.elementFromPoint !== 'function') {
  document.elementFromPoint = () => null
}

// jsdom 不实现 Range 的布局方法；编辑器有内容时聚焦会经 ProseMirror 的
// coordsAtPos → Range#getClientRects。补空实现让其降级，避免 unhandled error。
if (typeof Range !== 'undefined' && typeof Range.prototype.getClientRects !== 'function') {
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList
  Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
}

// Radix 的 Presence 用 `animationName` 判断是否需要等退场动画；jsdom 不会派发
// animationend，关闭的抽屉就会一直挂载，并把页面其余部分保持 aria-hidden——
// 「选完一项后点页面按钮」的用例会因此查不到元素。
//
// 这里只对「选择器」外壳（PickerModal 的 data-picker 抽屉）把关闭态动画置空，
// 等价于浏览器里退场瞬间完成；通用 Modal 抽屉保持原语义，用例仍按关闭态在 DOM 里断言。
if (typeof document !== 'undefined') {
  const style = document.createElement('style')
  style.textContent =
    "[data-vaul-drawer][data-picker][data-state='closed'] { animation-name: none !important; }"
  document.head.appendChild(style)
}
