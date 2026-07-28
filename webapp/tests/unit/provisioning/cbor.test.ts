import { describe, expect, it } from 'vitest'
import { decodeCbor, encodeCanonicalCbor, fromHex } from '@/features/provisioning/protocol/cbor'
import fixture from '../../fixtures/ubuntu-ble-v1.json'

describe('Ubuntu BLE canonical CBOR fixture', () => {
  it.each(fixture.cases)('re-encodes the canonical $method request byte-for-byte', (testCase) => {
    const request = decodeCbor(fromHex(testCase.request_cbor_hex))

    expect(toHex(encodeCanonicalCbor(request))).toBe(testCase.request_cbor_hex)
  })

  it.each(fixture.cases)('decodes the canonical $method response', (testCase) => {
    expect(decodeCbor(fromHex(testCase.response_cbor_hex))).toMatchObject({
      protocol_major: fixture.protocol_major,
      request_id: testCase.request_id,
    })
  })
})

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, '0')).join('')
}
