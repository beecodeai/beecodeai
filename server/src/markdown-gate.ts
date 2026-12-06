/** 发布口/上传口的 Markdown 校验门：内容问题 400，校验器故障 500 并记日志（含原始堆栈）。 */
import { MarkdownCheckerUnavailable } from './markdown-errors.js'
import {
  analyzeDocument,
  formatMarkdownIssues,
  lintMarkdown,
  type MarkdownAnalysis,
} from './markdown-lint.js'
import { RpcError } from './rpc.js'

/** 跑一次 Markdown 计算；校验器故障映射 500，日志带 requestId 与原始堆栈。 */
async function runMarkdownOrThrow<T>(
  run: () => Promise<T>,
  label: string,
  requestId: string,
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const stack =
      error instanceof MarkdownCheckerUnavailable && error.workerStack
        ? error.workerStack
        : error instanceof Error
          ? error.stack
          : undefined
    console.error(
      '[markdown] rid=' + requestId + ' checker failed: ' + label + ' ' + message,
      stack ?? error,
    )
    throw new RpcError('InternalError', '服务器内部错误，请稍后重试')
  }
}

/** 上传口：一次分析里同时拿格式问题与附件引用。 */
export async function analyzeDocumentOrThrow(
  content: string,
  label: string,
  requestId: string,
): Promise<MarkdownAnalysis> {
  return runMarkdownOrThrow(() => analyzeDocument(content), label, requestId)
}

/** 发布口：只要格式问题（评论正文、任务描述）。 */
export async function assertMarkdownOrThrow(
  content: string,
  label: string,
  requestId: string,
): Promise<void> {
  const issues = await runMarkdownOrThrow(() => lintMarkdown(content), label, requestId)
  if (issues.length > 0) throw new RpcError('InvalidParams', formatMarkdownIssues(label, issues))
}
