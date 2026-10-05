export interface BinaryResult {
  kind: 'binary'
  stream: ReadableStream<Uint8Array>
  sizeBytes: number
  filename: string
  mediaType: string
  /** 存在即为 206 分段响应；sizeBytes 为这一段的长度。 */
  range?: { start: number; end: number; total: number }
}
export function isBinaryResult(value: unknown): value is BinaryResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'binary',
  )
}
