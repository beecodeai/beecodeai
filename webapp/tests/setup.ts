import { setTimeout as delay } from 'node:timers/promises'
import { JSDOM } from 'jsdom'
import '@testing-library/jest-dom'
import { enableMapSet } from 'immer'

// Enable Map/Set support in Immer drafts (required by StateMachineContext)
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

// Node 26 默认暴露 Web Storage 全局（未传 --localstorage-file 时 localStorage 是
// undefined，Storage 是 Node 自己的类），会遮蔽 jsdom 注入的实现：直接用会抛
// "Cannot read properties of undefined (reading 'getItem')"，spy Storage.prototype
// 也拦不到应用写入。这里换成 jsdom 自己的 Storage 实例与类，测试在所有 Node 版本上
// 行为一致。
if (!(globalThis.localStorage instanceof globalThis.Storage)) {
  const dom = new JSDOM('', { url: 'http://localhost' })
  Object.defineProperty(globalThis, 'Storage', {
    value: dom.window.Storage,
    configurable: true,
    writable: true,
  })
  Object.defineProperty(globalThis, 'localStorage', {
    value: dom.window.localStorage,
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

// Radix 的弹层（FocusScope / Presence）在挂载与卸载时用 0ms 定时器派发事件。测试文件跑完时
// 这些定时器可能还没执行，而 jsdom 环境已销毁：此时 new CustomEvent(...) 取到的是 Node 的
// 全局实现，派发到旧文档元素上会抛「parameter 1 is not of type 'Event'」，被 vitest 记成
// unhandled error 判整轮失败（2026-12-10 夜间全量与 set-parent-picker 用例对得上）。
// 每个文件收尾时让出一次真实定时器，把这些回调留在还活着的环境里跑完。
afterAll(async () => {
  await delay(0)
})
