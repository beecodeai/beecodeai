/** 校验器自身故障（不是内容问题）：调用方应映射成服务器错误并记日志。 */
export class MarkdownCheckerUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'MarkdownCheckerUnavailable'
  }
}
