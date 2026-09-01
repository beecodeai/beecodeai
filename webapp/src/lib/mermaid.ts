/**
 * mermaid.ts — Mermaid 单例（懒加载 + 串行渲染队列）
 *
 * 设计要点：
 * - 动态 import('mermaid') 懒加载，不影响主 bundle
 * - 串行渲染队列，解决 mermaid.render() 并发不安全问题
 * - 初始化配置：startOnLoad: false, theme: 'default', securityLevel: 'strict'
 */

let initialized = false
const queue: Array<{
  id: string
  definition: string
  resolve: (svg: string) => void
  reject: (err: Error) => void
}> = []
let processing = false

async function processQueue() {
  if (processing) return
  processing = true
  while (queue.length > 0) {
    const task = queue.shift()!
    try {
      const mermaid = (await import('mermaid')).default
      if (!initialized) {
        mermaid.initialize({
          startOnLoad: false,
          theme: 'default',
          securityLevel: 'strict',
          suppressErrorRendering: true,
        })
        initialized = true
      }
      const { svg } = await mermaid.render(task.id, task.definition)
      task.resolve(svg)
    } catch (err) {
      task.reject(err instanceof Error ? err : new Error(String(err)))
    }
  }
  processing = false
}

export async function renderMermaid(id: string, definition: string): Promise<string> {
  return new Promise((resolve, reject) => {
    queue.push({ id, definition, resolve, reject })
    processQueue()
  })
}
