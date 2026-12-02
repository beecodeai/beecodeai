/**
 * Mermaid 校验模块（会被单独打包成压缩文件，在 Worker 里按需加载）。
 *
 * 为什么需要 DOM：Mermaid 11 在 parse 阶段用 DOMPurify 处理标签，部分图（如带 box 的
 * 时序图）还会直接访问 window；Node 下没有这些全局时 DOMPurify 的默认导出是工厂函数，
 * Mermaid 也会抛 `window is not defined`。这里用 Happy DOM 建一个实例，把方法挂回
 * DOMPurify 导出，并把浏览器全局指向它——只在 Worker 线程内生效，不影响服务器主线程。
 *
 * 初始化后用一张最小图自检：自检失败说明是运行环境/加载问题（内部故障）；自检通过后，
 * 后续 parse 抛错都按图的内容问题处理——不靠错误文案里出现的词判断。
 */
import createDOMPurify from 'dompurify'
import { Window } from 'happy-dom'

type Mermaid = {
  initialize: (config: Record<string, unknown>) => void
  parse: (definition: string) => Promise<unknown>
}

let parser: Promise<Mermaid> | undefined

/** 把 Happy DOM 的浏览器全局装到当前线程（幂等）。 */
function installBrowserGlobals(target: Window): void {
  const scope = globalThis as unknown as Record<string, unknown>
  const globals: Record<string, unknown> = {
    window: target,
    document: target.document,
    DOMParser: (target as unknown as Record<string, unknown>).DOMParser,
    HTMLElement: (target as unknown as Record<string, unknown>).HTMLElement,
    SVGElement: (target as unknown as Record<string, unknown>).SVGElement,
    Element: (target as unknown as Record<string, unknown>).Element,
    Node: (target as unknown as Record<string, unknown>).Node,
    MutationObserver: (target as unknown as Record<string, unknown>).MutationObserver,
    XMLSerializer: (target as unknown as Record<string, unknown>).XMLSerializer,
    getComputedStyle: (target as unknown as Record<string, unknown>).getComputedStyle,
    navigator: target.navigator,
  }
  for (const [key, value] of Object.entries(globals)) {
    if (value === undefined) continue
    try {
      Object.defineProperty(scope, key, { value, configurable: true, writable: true })
    } catch {
      // 某些全局在运行时不可配置；跳过不影响其它注入。
    }
  }
}

async function createParser(): Promise<Mermaid> {
  const window = new Window()
  installBrowserGlobals(window)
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
  // 自检：用一张最小图确认解析环境可用；失败视为内部故障，不把后续错误归给内容。
  await mermaid.parse('flowchart TD\n A-->B')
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
