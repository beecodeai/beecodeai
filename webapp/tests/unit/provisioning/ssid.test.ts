import { describe, expect, it } from 'vitest'
import { decodeSsidForDisplay } from '@/features/provisioning/ssid'

describe('SSID handling', () => {
  it('keeps non-UTF-8 bytes intact while giving customers a safe label', () => {
    const bytes = Uint8Array.from([0xff, 0x01, 0xa1, 0xb2])

    expect(decodeSsidForDisplay(bytes)).toEqual({
      bytes,
      label: '名称无法显示 · A1B2',
    })
  })
})
