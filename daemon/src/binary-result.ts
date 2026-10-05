export interface BinaryResult {
  kind: 'binary'
  stream: ReadableStream<Uint8Array>
  /** 确定长度的响应体；优先于 stream（Uint8Array 在 Bun 真实 socket 上保住 Content-Length） */
  body?: BodyInit | Uint8Array
  sizeBytes: number
  /** 存在即为 206 分段响应；total 是本次 open 时文件的真实大小。 */
  range?: { start: number; end: number; total: number }
  /** 该响应真正按字节窗口读取；为 true 时 HTTP 层声明 Accept-Ranges: bytes。 */
  acceptRanges?: boolean
}

export function isBinaryResult(value: unknown): value is BinaryResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'binary',
  )
}
