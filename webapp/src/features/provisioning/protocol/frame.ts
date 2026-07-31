const PROTOCOL_VERSION = 1
const HEADER_BYTES = 9
const START_LENGTH_BYTES = 2
const MAX_MESSAGE_LENGTH = 8_192

export const FRAME_KIND = {
  request: 1,
  response: 2,
} as const

export const FRAME_FLAGS = {
  start: 0x01,
  end: 0x02,
} as const

export type FrameKind = (typeof FRAME_KIND)[keyof typeof FRAME_KIND]

export interface ProvisioningFrame {
  kind: FrameKind
  flags: number
  requestId: number
  sequence: number
  totalLength?: number
  payload: Uint8Array
}

export interface CompleteMessage {
  requestId: number
  payload: Uint8Array
}

export function encodeFrames({
  kind,
  requestId,
  payload,
  maxPayloadBytes,
}: {
  kind: FrameKind
  requestId: number
  payload: Uint8Array
  maxPayloadBytes: number
}): Uint8Array[] {
  if (
    (kind !== FRAME_KIND.request && kind !== FRAME_KIND.response) ||
    !Number.isInteger(requestId) ||
    requestId < 0 ||
    requestId > 0xffff_ffff ||
    !Number.isInteger(maxPayloadBytes)
  ) {
    throw new Error('protocol.invalid_frame')
  }
  if (payload.length < 1 || payload.length > MAX_MESSAGE_LENGTH) {
    throw new Error('protocol.invalid_frame')
  }
  if (maxPayloadBytes < HEADER_BYTES + START_LENGTH_BYTES + 1 || maxPayloadBytes > 65_535) {
    throw new Error('protocol.invalid_frame')
  }

  const frames: Uint8Array[] = []
  let offset = 0
  let sequence = 0

  while (offset < payload.length) {
    const isStart = offset === 0
    const capacity = maxPayloadBytes - HEADER_BYTES - (isStart ? START_LENGTH_BYTES : 0)
    const chunk = payload.slice(offset, offset + capacity)
    const isEnd = offset + chunk.length === payload.length
    const frame = new Uint8Array(HEADER_BYTES + (isStart ? START_LENGTH_BYTES : 0) + chunk.length)
    const view = new DataView(frame.buffer)

    frame[0] = PROTOCOL_VERSION
    frame[1] = kind
    frame[2] = (isStart ? FRAME_FLAGS.start : 0) | (isEnd ? FRAME_FLAGS.end : 0)
    view.setUint32(3, requestId, false)
    view.setUint16(7, sequence, false)
    let payloadOffset = HEADER_BYTES
    if (isStart) {
      view.setUint16(payloadOffset, payload.length, false)
      payloadOffset += START_LENGTH_BYTES
    }
    frame.set(chunk, payloadOffset)
    frames.push(frame)
    offset += chunk.length
    sequence += 1
  }

  return frames
}

export function decodeFrame(bytes: Uint8Array): ProvisioningFrame {
  if (bytes.length < HEADER_BYTES) {
    throw new Error('protocol.invalid_frame')
  }
  if (bytes[0] !== PROTOCOL_VERSION) throw new Error('protocol.unsupported')
  const kind = bytes[1]
  if (kind !== FRAME_KIND.request && kind !== FRAME_KIND.response) {
    throw new Error('protocol.invalid_frame')
  }
  const flags = bytes[2]
  if ((flags & ~(FRAME_FLAGS.start | FRAME_FLAGS.end)) !== 0) {
    throw new Error('protocol.invalid_frame')
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const isStart = (flags & FRAME_FLAGS.start) !== 0
  const payloadOffset = HEADER_BYTES + (isStart ? START_LENGTH_BYTES : 0)
  if (bytes.length < payloadOffset) {
    throw new Error('protocol.invalid_frame')
  }
  const totalLength = isStart ? view.getUint16(HEADER_BYTES, false) : undefined
  if (totalLength !== undefined && (totalLength < 1 || totalLength > MAX_MESSAGE_LENGTH)) {
    throw new Error('protocol.invalid_frame')
  }

  const payload = bytes.slice(payloadOffset)
  if (payload.length === 0) throw new Error('protocol.invalid_frame')
  return {
    kind,
    flags,
    requestId: view.getUint32(3, false),
    sequence: view.getUint16(7, false),
    totalLength,
    payload,
  }
}

export class FrameReassembler {
  #current: {
    requestId: number
    nextSequence: number
    totalLength: number
    receivedLength: number
    chunks: Uint8Array[]
  } | null = null
  readonly #expectedKind: FrameKind

  constructor(expectedKind: FrameKind) {
    this.#expectedKind = expectedKind
  }

  push(frame: ProvisioningFrame): CompleteMessage | null {
    if (frame.kind !== this.#expectedKind) return this.fail()

    const isStart = (frame.flags & FRAME_FLAGS.start) !== 0
    const isEnd = (frame.flags & FRAME_FLAGS.end) !== 0
    if (isStart) {
      if (this.#current || frame.sequence !== 0 || frame.totalLength === undefined)
        return this.fail()
      this.#current = {
        requestId: frame.requestId,
        nextSequence: 1,
        totalLength: frame.totalLength,
        receivedLength: frame.payload.length,
        chunks: [frame.payload],
      }
    } else {
      const current = this.#current
      if (
        !current ||
        frame.requestId !== current.requestId ||
        frame.sequence !== current.nextSequence
      ) {
        return this.fail()
      }
      current.nextSequence += 1
      current.receivedLength += frame.payload.length
      current.chunks.push(frame.payload)
    }

    const current = this.#current
    if (
      !current ||
      current.receivedLength > current.totalLength ||
      (current.receivedLength === current.totalLength && !isEnd)
    ) {
      return this.fail()
    }

    if (!isEnd) return null

    const payload = joinChunks(current.chunks)
    this.#current = null
    if (payload.length !== current.totalLength) return this.fail()
    return { requestId: current.requestId, payload }
  }

  reset(): void {
    this.#current = null
  }

  private fail(): never {
    this.#current = null
    throw new Error('protocol.invalid_frame')
  }
}

function joinChunks(chunks: Uint8Array[]): Uint8Array {
  const length = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const payload = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    payload.set(chunk, offset)
    offset += chunk.length
  }
  return payload
}
