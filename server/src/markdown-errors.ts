/** 校验器自身故障（不是内容问题）：调用方应映射成服务器错误并记日志。 */
export class MarkdownCheckerUnavailable extends Error {
  /** Worker 里原始异常的堆栈（跨线程只能传字符串）。 */
  workerStack?: string

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'MarkdownCheckerUnavailable'
  }
}
