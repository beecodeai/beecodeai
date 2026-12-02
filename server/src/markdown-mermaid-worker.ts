/**
 * Mermaid 校验 Worker（产物里的独立小文件，不打包 Mermaid 本体）。
 *
 * - 开发/测试：直接动态 import 同目录的 runner.ts；
 * - 生产：读同目录的 markdown-mermaid-runner.js.br，解压后以 blob: 模块加载。
 *   用 blob: 而不是 data:：实测非法语法反复报错时 data: 路径会让 RSS 异常上涨。
 *
 * 错误按原因分开：语法错误回给调用方（内容问题）；加载/内部异常带原始 stack 回传，
 * 由服务端映射成 500 并只写日志。
 */
import { readFileSync } from 'node:fs'
import { brotliDecompressSync } from 'node:zlib'

type Mermaid = {
  parse: (definition: string) => Promise<unknown>
}

type Runner = {
  mermaidParser: () => Promise<Mermaid>
}

const scope = globalThis as unknown as {
  onmessage: ((event: { data: unknown }) => void) | null
  postMessage: (value: unknown) => void
}

let runner: Promise<Runner> | undefined

async function loadRunner(): Promise<Runner> {
  if (import.meta.url.endsWith('.ts')) {
    const href = new URL('./markdown-mermaid-runner' + '.ts', import.meta.url).href
    return (await import(href)) as Runner
  }
  const file = new URL('./markdown-mermaid-runner' + '.js' + '.br', import.meta.url)
  const code = brotliDecompressSync(readFileSync(file)).toString('utf8')
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
  return (await import(url)) as Runner
}

async function getParser(): Promise<Mermaid> {
  try {
    runner ??= loadRunner()
    const loaded = await runner
    return await loaded.mermaidParser()
  } catch (error) {
    runner = undefined
    throw error
  }
}

function stackOf(error: unknown): string {
  if (error instanceof Error && typeof error.stack === 'string') return error.stack
  return String(error)
}

/** Mermaid 的语法错误文案；其余异常一律视为校验器内部故障。 */
function isSyntaxError(message: string): boolean {
  return (
    /^(Parse error|Lexical error|No diagram type detected|UnknownDiagramError)/i.test(message) ||
    message.includes("Expecting '")
  )
}

scope.onmessage = (event) => {
  const input = event.data as { id: number; definition: string }
  void (async () => {
    let parser: Mermaid
    try {
      parser = await getParser()
    } catch (error) {
      scope.postMessage({
        id: input.id,
        ok: false,
        internal: true,
        message: error instanceof Error ? error.message : String(error),
        stack: stackOf(error),
      })
      return
    }
    try {
      await parser.parse(input.definition)
      scope.postMessage({ id: input.id, ok: true })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const internal = !isSyntaxError(message)
      scope.postMessage({
        id: input.id,
        ok: false,
        internal,
        message,
        ...(internal ? { stack: stackOf(error) } : {}),
      })
    }
  })()
}
