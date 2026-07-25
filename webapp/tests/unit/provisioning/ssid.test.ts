import { describe, expect, it } from 'vitest'
import { decodeSsidForDisplay, encodeHiddenSsid } from '@/features/provisioning/ssid'

describe('SSID handling', () => {
  it('keeps non-UTF-8 bytes intact while giving customers a safe label', () => {
    const bytes = Uint8Array.from([0xff, 0x01, 0xa1, 0xb2])

    expect(decodeSsidForDisplay(bytes)).toEqual({
      bytes,
      label: '名称无法显示 · A1B2',
    })
  })

  it('validates hidden SSIDs by UTF-8 byte length rather than character count', () => {
    expect(encodeHiddenSsid('网络')).toEqual(new TextEncoder().encode('网络'))
    expect(() => encodeHiddenSsid('')).toThrow('protocol.invalid_request')
    expect(() => encodeHiddenSsid('界'.repeat(11))).toThrow('protocol.invalid_request')
  })
})
