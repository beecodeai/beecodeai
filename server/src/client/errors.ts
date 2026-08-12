/**
 * SDK 客户端错误类型
 */

export class SdkTransportError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
  ) {
    super(message)
    this.name = 'SdkTransportError'
  }
}
