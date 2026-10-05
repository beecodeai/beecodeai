export interface BinaryResult {
  kind: 'binary'
  stream: ReadableStream<Uint8Array>
  sizeBytes: number
  filename: string
  mediaType: string
  /** 存在即为 206 分段响应；sizeBytes 为这一段的长度。 */
  range?: { start: number; end: number; total: number }
  /** 该资源真正支持 Range；只有为 true 才向客户端声明 Accept-Ranges。 */
  acceptRanges?: boolean
  /**
   * 上游已格式化的 Content-Range（workfile 路径原样 relay daemon 的 206 头）。
   * 存在即为 206；Server 不解析、不重组这个范围字符串。
   */
  contentRange?: string
  /** 存在即为 416：请求的 Range 对 total 不可满足，body 为空。 */
  rangeNotSatisfiable?: { total: number }
}

export function isBinaryResult(value: unknown): value is BinaryResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'binary',
  )
}

/** 无正文的占位流，供 HEAD / 416 等不产生字节的 BinaryResult 使用。 */
export function emptyBinaryStream(): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close()
    },
  })
}
