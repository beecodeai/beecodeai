export interface BinaryResult {
  kind: 'binary'
  bytes: Buffer
  filename: string
  mediaType: string
}
export function isBinaryResult(value: unknown): value is BinaryResult {
  return Boolean(
    value && typeof value === 'object' && (value as { kind?: string }).kind === 'binary',
  )
}
