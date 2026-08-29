const utf8Encoder = new TextEncoder()

export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  return Math.ceil(utf8Encoder.encode(text).byteLength / 4)
}
