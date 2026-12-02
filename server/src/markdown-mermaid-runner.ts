/**
 * Mermaid 校验模块（会被单独打包成压缩文件，在 Worker 里按需加载）。
 *
 * 为什么需要 DOM：Mermaid 11 在 parse 阶段用 DOMPurify 处理标签，Node 下没有 DOM 时
 * DOMPurify 的默认导出是工厂函数（没有 addHook/sanitize）。这里用 Happy DOM 建一个实例，
 * 把方法挂回模块导出——不污染 globalThis，也不改 Mermaid 源码。
 */
import createDOMPurify from 'dompurify'
import { Window } from 'happy-dom'

type Mermaid = {
  initialize: (config: Record<string, unknown>) => void
  parse: (definition: string) => Promise<unknown>
}

let parser: Promise<Mermaid> | undefined

async function createParser(): Promise<Mermaid> {
  const window = new Window()
  const purifier = createDOMPurify(window as unknown as Window)
  const keys = [
    'sanitize',
    'addHook',
    'removeHook',
    'removeHooks',
    'removeAllHooks',
    'setConfig',
    'clearConfig',
    'isValidAttribute',
    'version',
    'isSupported',
    'removed',
  ] as const
  for (const key of keys) {
    Object.defineProperty(createDOMPurify, key, {
      value: (purifier as unknown as Record<string, unknown>)[key],
      configurable: true,
      writable: true,
    })
  }
  const { default: mermaid } = (await import('mermaid')) as unknown as { default: Mermaid }
  mermaid.initialize({ startOnLoad: false, suppressErrorRendering: true })
  return mermaid
}

/** 懒初始化；初始化失败时清空缓存，下一次请求重试。 */
export function mermaidParser(): Promise<Mermaid> {
  parser ??= createParser().catch((error: unknown) => {
    parser = undefined
    throw error
  })
  return parser
}
