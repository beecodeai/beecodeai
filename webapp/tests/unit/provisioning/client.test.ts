import { describe, expect, it, vi } from 'vitest'
import type { BleTransport } from '@/features/provisioning/ble/transport'
import { PROVISIONING_GATT } from '@/features/provisioning/ble/transport'
import { encodeCanonicalCbor } from '@/features/provisioning/protocol/cbor'
import { ProvisioningClient } from '@/features/provisioning/protocol/client'
import { encodeFrames, FRAME_KIND } from '@/features/provisioning/protocol/frame'

describe('ProvisioningClient', () => {
  it('sends session.open before admitting a new connection', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const write = vi.fn().mockResolvedValue(undefined)
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn(),
      createBond: vi.fn(),
      disconnect: vi.fn(),
      getMtu: vi.fn().mockResolvedValue(23),
      read: vi
        .fn()
        .mockResolvedValue(encodeCanonicalCbor({ protocol_major: 1, max_message_length: 8192 })),
      write,
      subscribe: vi.fn().mockImplementation(async (_id, _characteristic, callback) => {
        onResponse = callback
      }),
      unsubscribe: vi.fn(),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(write).toHaveBeenCalled())
    const response = encodeCanonicalCbor({
      protocol_major: 1,
      request_id: 1,
      ok: true,
      result: { accepted: true },
    })
    for (const frame of encodeFrames({
      kind: FRAME_KIND.response,
      requestId: 1,
      payload: response,
      maxPayloadBytes: 20,
    }))
      onResponse!(frame)

    await expect(admission).resolves.toBeUndefined()
    expect(write).toHaveBeenCalledWith(
      'ephemeral',
      PROVISIONING_GATT.request,
      expect.any(Uint8Array),
    )
  })
})
