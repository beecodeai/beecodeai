/** 发布口/上传口的 Markdown 校验门：内容问题 400，校验器故障 500 并记日志（含原始堆栈）。 */
import { MarkdownCheckerUnavailable } from './markdown-errors.js'
import { formatMarkdownIssues, lintMarkdown } from './markdown-lint.js'
import { RpcError } from './rpc.js'

export async function assertMarkdownOrThrow(
  content: string,
  label: string,
  requestId: string,
): Promise<void> {
  let issues: Awaited<ReturnType<typeof lintMarkdown>>
  try {
    issues = await lintMarkdown(content)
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
  if (issues.length > 0) throw new RpcError('InvalidParams', formatMarkdownIssues(label, issues))
}
