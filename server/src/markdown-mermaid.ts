/**
 * Mermaid 校验入口：懒创建独立 Worker，串行解析。
 *
 * Worker 脚本本身很小；Mermaid + Happy DOM 的校验模块以 Brotli 压缩随产物发布，
 * 由 Worker 在第一次遇到图时解压并以 blob: 模块加载（见 markdown-mermaid-worker.ts）。
 * 加载/运行失败属于校验器故障，抛 MarkdownCheckerUnavailable 并保留 Worker 原始堆栈；
 * 语法错误作为结果返回。
 */
import { MarkdownCheckerUnavailable } from './markdown-errors.js'

export type MermaidParseResult = { ok: true } | { ok: false; message: string }

interface PendingRequest {
  resolve: (result: MermaidParseResult) => void
  reject: (error: unknown) => void
}

const pending = new Map<number, PendingRequest>()
let worker: Worker | null = null
let sequence = 0
let chain: Promise<unknown> = Promise.resolve()

function workerUrl(): URL {
  const extension = import.meta.url.endsWith('.ts') ? '.ts' : '.js'
  return new URL('./markdown-mermaid-worker' + extension, import.meta.url)
}

function checkerError(message: string, stack?: string): MarkdownCheckerUnavailable {
  const error = new MarkdownCheckerUnavailable(message)
  if (stack) error.workerStack = stack
  return error
}

function rejectAll(error: Error): void {
  for (const request of pending.values()) request.reject(error)
  pending.clear()
}

function ensureWorker(): Worker {
  if (worker !== null) return worker
  const created = new Worker(workerUrl(), { type: 'module', ref: false })
  created.onmessage = (event: MessageEvent) => {
    const data = event.data as {
      id?: number
      ok?: boolean
      internal?: boolean
      message?: string
      stack?: string
    }
    if (typeof data?.id !== 'number') return
    const request = pending.get(data.id)
    if (!request) return
    pending.delete(data.id)
    if (data.ok === true) request.resolve({ ok: true })
    else if (data.internal === true)
      request.reject(checkerError(data.message ?? 'Mermaid 校验器加载失败', data.stack))
    else request.resolve({ ok: false, message: data.message ?? 'Mermaid 语法错误' })
  }
  created.onerror = (event: ErrorEvent) => {
    const message = event.message || 'Mermaid 校验 Worker 运行失败'
    rejectAll(checkerError(message, event.error instanceof Error ? event.error.stack : undefined))
    try {
      created.terminate()
    } catch {
      // Worker 可能已经退出，忽略。
    }
    if (worker === created) worker = null
  }
  worker = created
  return created
}

function send(definition: string): Promise<MermaidParseResult> {
  return new Promise<MermaidParseResult>((resolve, reject) => {
    sequence += 1
    const id = sequence
    pending.set(id, { resolve, reject })
    try {
      ensureWorker().postMessage({ id, definition })
    } catch (error) {
      pending.delete(id)
      reject(
        checkerError(
          error instanceof Error ? error.message : String(error),
          error instanceof Error ? error.stack : undefined,
        ),
      )
    }
  })
}

/** 串行解析：Worker 一次只处理一个定义，避免并发状态互相污染。 */
export function parseMermaid(definition: string): Promise<MermaidParseResult> {
  const run = chain.then(
    () => send(definition),
    () => send(definition),
  )
  chain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
