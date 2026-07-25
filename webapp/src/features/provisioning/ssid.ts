const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export interface SsidDisplay {
  bytes: Uint8Array
  label: string
}

export function decodeSsidForDisplay(bytes: Uint8Array): SsidDisplay {
  try {
    return { bytes, label: decoder.decode(bytes) }
  } catch {
    const suffix = [...bytes.slice(-2)]
      .map((value) => value.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()
    return { bytes, label: `名称无法显示 · ${suffix}` }
  }
}

export function encodeHiddenSsid(value: string): Uint8Array {
  const bytes = encoder.encode(value)
  if (bytes.length < 1 || bytes.length > 32) throw new Error('protocol.invalid_request')
  return bytes
}
