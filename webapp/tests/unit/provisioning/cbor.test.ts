import { describe, expect, it } from 'vitest'
import { decodeCbor, encodeCanonicalCbor, fromHex } from '@/features/provisioning/protocol/cbor'
import fixture from '../../fixtures/ubuntu-ble-v1.json'

describe('Ubuntu BLE canonical CBOR fixture', () => {
  it('preserves a CBOR uint64 as bigint without losing precision', () => {
    expect(decodeCbor(fromHex('1b0000000400000000'))).toBe(17179869184n)
  })

  it.each(fixture.cases)('re-encodes the canonical $method request byte-for-byte', (testCase) => {
    const request = decodeCbor(fromHex(testCase.request_cbor_hex))

    expect(toHex(encodeCanonicalCbor(request))).toBe(testCase.request_cbor_hex)
  })

  it.each(fixture.cases)('decodes the canonical $method response', (testCase) => {
    const response = decodeCbor(fromHex(testCase.response_cbor_hex))
    expect(toHex(encodeCanonicalCbor(response as never))).toBe(testCase.response_cbor_hex)
  })
})

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}
