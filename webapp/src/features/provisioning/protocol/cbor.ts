import { decode } from 'cbor-x'

type CborValue =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | CborValue[]
  | { [key: string]: CborValue }

/** Encode the limited v1 value set using RFC 8949 deterministic map ordering. */
export function encodeCanonicalCbor(value: CborValue): Uint8Array {
  if (value === null) return Uint8Array.of(0xf6)
  if (value === false) return Uint8Array.of(0xf4)
  if (value === true) return Uint8Array.of(0xf5)
  if (typeof value === 'number') return encodeInteger(value)
  if (typeof value === 'string') return encodeBytes(3, new TextEncoder().encode(value))
  if (value instanceof Uint8Array) return encodeBytes(2, value)
  if (Array.isArray(value))
    return concat([encodeHead(4, value.length), ...value.map(encodeCanonicalCbor)])
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([key, entryValue]) => ({
      encodedKey: encodeCanonicalCbor(key),
      encodedValue: encodeCanonicalCbor(entryValue),
    }))
    entries.sort((left, right) => compareBytes(left.encodedKey, right.encodedKey))
    return concat([
      encodeHead(5, entries.length),
      ...entries.flatMap(({ encodedKey, encodedValue }) => [encodedKey, encodedValue]),
    ])
  }
  throw new Error('protocol.invalid_request')
}

export function decodeCbor(bytes: Uint8Array): unknown {
  try {
    return normalizeDecodedValue(decode(bytes))
  } catch {
    throw new Error('protocol.invalid_frame')
  }
}

function normalizeDecodedValue(value: unknown): unknown {
  if (value instanceof Map) {
    const result: Record<string, unknown> = {}
    for (const [key, entryValue] of value) {
      if (typeof key !== 'string') throw new Error('protocol.invalid_frame')
      result[key] = normalizeDecodedValue(entryValue)
    }
    return result
  }
  if (Array.isArray(value)) return value.map(normalizeDecodedValue)
  return value
}

export function fromHex(hex: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(hex)) throw new Error('protocol.invalid_frame')
  return Uint8Array.from(hex.match(/../g)!.map((part) => Number.parseInt(part, 16)))
}

function encodeInteger(value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error('protocol.invalid_request')
  }
  return encodeHead(0, value)
}

function encodeBytes(major: number, bytes: Uint8Array): Uint8Array {
  return concat([encodeHead(major, bytes.length), bytes])
}

function encodeHead(major: number, value: number): Uint8Array {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error('protocol.invalid_request')
  }
  if (value < 24) return Uint8Array.of((major << 5) | value)
  if (value <= 0xff) return Uint8Array.of((major << 5) | 24, value)
  if (value <= 0xffff) return Uint8Array.of((major << 5) | 25, value >> 8, value & 0xff)
  return Uint8Array.of(
    (major << 5) | 26,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  )
}

function concat(chunks: Uint8Array[]): Uint8Array {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0)
  const result = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.length
  }
  return result
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  if (left.length !== right.length) return left.length - right.length
  for (let index = 0; index < left.length; index += 1) {
    const difference = left[index]! - right[index]!
    if (difference !== 0) return difference
  }
  return 0
}
