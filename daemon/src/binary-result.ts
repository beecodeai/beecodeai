export interface BinaryResult {
  kind: 'binary'
  stream: ReadableStream<Uint8Array>
  body?: BodyInit
  sizeBytes: number
  mediaType: string
}

export function isBinaryResult(value: unknown): value is BinaryResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'binary',
  )
}
