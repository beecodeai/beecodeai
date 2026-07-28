import { describe, expect, it } from 'vitest'
import {
  decodeFrame,
  encodeFrames,
  FRAME_FLAGS,
  FRAME_KIND,
  FrameReassembler,
} from '@/features/provisioning/protocol/frame'

describe('BLE provisioning frame codec', () => {
  it('uses the fixed big-endian first-frame layout at the default 20 byte ATT payload', () => {
    const frames = encodeFrames({
      kind: FRAME_KIND.request,
      requestId: 0x01020304,
      payload: Uint8Array.from({ length: 12 }, (_, index) => index),
      maxPayloadBytes: 20,
    })

    expect(frames).toHaveLength(2)
    expect([...frames[0]!]).toEqual([
      1,
      FRAME_KIND.request,
      FRAME_FLAGS.start,
      1,
      2,
      3,
      4,
      0,
      0,
      0,
      12,
      0,
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
    ])
    expect([...frames[1]!]).toEqual([
      1,
      FRAME_KIND.request,
      FRAME_FLAGS.end,
      1,
      2,
      3,
      4,
      0,
      1,
      9,
      10,
      11,
    ])
  })

  it('reassembles a complete response only when sequence and total length match', () => {
    const payload = Uint8Array.from({ length: 12 }, (_, index) => 0xaa + index)
    const frames = encodeFrames({
      kind: FRAME_KIND.response,
      requestId: 99,
      payload,
      maxPayloadBytes: 20,
    })
    const reassembler = new FrameReassembler(FRAME_KIND.response)

    expect(reassembler.push(decodeFrame(frames[0]!))).toBeNull()
    expect(reassembler.push(decodeFrame(frames[1]!))).toEqual({ requestId: 99, payload })
  })

  it('rejects an out-of-order fragment instead of accepting corrupted data', () => {
    const frames = encodeFrames({
      kind: FRAME_KIND.response,
      requestId: 99,
      payload: Uint8Array.from({ length: 12 }, (_, index) => index),
      maxPayloadBytes: 20,
    })
    const reassembler = new FrameReassembler(FRAME_KIND.response)

    expect(() => reassembler.push(decodeFrame(frames[1]!))).toThrow('protocol.invalid_frame')
  })

  it('rejects an unsupported frame version with the upgrade error code', () => {
    const frame = Uint8Array.from([
      2,
      FRAME_KIND.response,
      FRAME_FLAGS.start | FRAME_FLAGS.end,
      0,
      0,
      0,
      1,
      0,
      0,
      0,
      1,
      1,
    ])
    expect(() => decodeFrame(frame)).toThrow('protocol.unsupported')
  })

  it('never buffers more bytes than a declared message length', () => {
    const reassembler = new FrameReassembler(FRAME_KIND.response)
    const start = decodeFrame(Uint8Array.from([1, 2, 1, 0, 0, 0, 1, 0, 0, 0, 2, 1]))
    const extra = decodeFrame(Uint8Array.from([1, 2, 0, 0, 0, 0, 1, 0, 1, 2]))
    expect(reassembler.push(start)).toBeNull()
    expect(() => reassembler.push(extra)).toThrow('protocol.invalid_frame')
  })

  it('rejects non-integer encoding arguments instead of truncating or looping', () => {
    expect(() =>
      encodeFrames({
        kind: FRAME_KIND.request,
        requestId: Number.NaN,
        payload: Uint8Array.of(1),
        maxPayloadBytes: 20,
      }),
    ).toThrow('protocol.invalid_frame')
    expect(() =>
      encodeFrames({
        kind: FRAME_KIND.request,
        requestId: 1,
        payload: Uint8Array.of(1),
        maxPayloadBytes: Number.NaN,
      }),
    ).toThrow('protocol.invalid_frame')
  })

  it('rejects a zero-payload fragment and an exact-length message without END', () => {
    expect(() => decodeFrame(Uint8Array.from([1, 2, 1, 0, 0, 0, 1, 0, 0, 0, 1]))).toThrow(
      'protocol.invalid_frame',
    )
    const reassembler = new FrameReassembler(FRAME_KIND.response)
    const completeWithoutEnd = decodeFrame(Uint8Array.from([1, 2, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1]))
    expect(() => reassembler.push(completeWithoutEnd)).toThrow('protocol.invalid_frame')
  })
})
