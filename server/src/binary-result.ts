export interface BinaryResult {
  kind: 'binary'
  stream: ReadableStream<Uint8Array>
  sizeBytes: number
  filename: string
  mediaType: string
  isTemporaryCredential?: boolean
}
export function isBinaryResult(value: unknown): value is BinaryResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'binary',
  )
}
