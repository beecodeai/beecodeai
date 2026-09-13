export interface BinaryResult {
  kind: 'binary'
  stream: ReadableStream<Uint8Array>
  /** 确定长度的响应体；优先于 stream（Uint8Array 在 Bun 真实 socket 上保住 Content-Length） */
  body?: BodyInit | Uint8Array
  sizeBytes: number
}

export function isBinaryResult(value: unknown): value is BinaryResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'binary',
  )
}
