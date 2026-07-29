import type { BleTransport } from '../ble/transport'
import { PROVISIONING_GATT } from '../ble/transport'
import { decodeCbor, encodeCanonicalCbor } from './cbor'
import { decodeFrame, encodeFrames, FRAME_KIND, FrameReassembler } from './frame'

const PROTOCOL_MAJOR = 1

export class ProvisioningClient {
  readonly transport: BleTransport
  readonly connectionId: string
  readonly onDisconnect: () => void
  private mtuPayloadSize = 20
  private nextRequestIdValue = 1
  private pending: PendingRequest | null = null
  private reassembler = new FrameReassembler(FRAME_KIND.response)
  private retiredRequestIds = new Set<number>()
  private connected = false
  private closed = false
  private disconnectNotified = false

  constructor(transport: BleTransport, connectionId: string, onDisconnect: () => void) {
    this.transport = transport
    this.connectionId = connectionId
    this.onDisconnect = onDisconnect
  }

  async connectAndAdmit(): Promise<Record<string, unknown>> {
    await this.transport.connect(this.connectionId, () => this.handleDisconnect())
    this.ensureActive()
    this.connected = true
    await this.transport.createBond(this.connectionId)
    this.ensureActive()
    await this.transport.subscribe(this.connectionId, PROVISIONING_GATT.response, (value) => {
      this.handleResponse(value)
    })
    this.ensureActive()
    try {
      this.mtuPayloadSize = Math.max(
        20,
        Math.min(512, (await this.transport.getMtu(this.connectionId)) - 3),
      )
    } catch {
      this.mtuPayloadSize = 20
    }
    this.ensureActive()
    const result = await this.request(
      'session.open',
      { client: 'ubuntu-setup-app', version: 1 },
      30_000,
    )
    const admission = asRecord(result)
    if (admission.accepted !== true) throw new Error('protocol.unsupported')
    return asRecord(admission.device)
  }

  request(method: string, params: Record<string, CborParam>, timeoutMs = 10_000): Promise<unknown> {
    if (!this.connected || this.closed) return Promise.reject(new Error('transport.disconnected'))
    if (this.pending) return Promise.reject(new Error('control.busy'))
    const requestId = this.nextRequestId()
    const payload = encodeCanonicalCbor({
      protocol_major: PROTOCOL_MAJOR,
      request_id: requestId,
      method,
      params,
    })
    const frames = encodeFrames({
      kind: FRAME_KIND.request,
      requestId,
      payload,
      maxPayloadBytes: this.mtuPayloadSize,
    })
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.retiredRequestIds.add(requestId)
        this.reassembler.reset()
        this.pending = null
        if (method === 'wifi.connect') void this.close()
        reject(new Error('transport.timeout'))
      }, timeoutMs)
      this.pending = { requestId, resolve, reject, timer }
      void this.writeFrames(frames).catch(() => {
        this.rejectPending(new Error('transport.disconnected'))
        void this.close()
      })
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.reassembler.reset()
    this.rejectPending(new Error('transport.disconnected'))
    this.notifyDisconnect()
    await this.transport
      .unsubscribe(this.connectionId, PROVISIONING_GATT.response)
      .catch(() => undefined)
    await this.transport.disconnect(this.connectionId).catch(() => undefined)
  }

  private async writeFrames(frames: Uint8Array[]): Promise<void> {
    for (const frame of frames)
      await this.transport.write(this.connectionId, PROVISIONING_GATT.request, frame)
  }

  private handleResponse(value: Uint8Array): void {
    try {
      const frame = decodeFrame(value)
      if (this.retiredRequestIds.has(frame.requestId)) return
      const message = this.reassembler.push(frame)
      if (!message || this.retiredRequestIds.has(message.requestId)) return
      const response = asRecord(decodeCbor(message.payload))
      if (response.protocol_major !== PROTOCOL_MAJOR || response.request_id !== message.requestId) {
        this.rejectPending(new Error('protocol.invalid_frame'))
        void this.close()
        return
      }
      if (!this.pending || this.pending.requestId !== message.requestId) {
        this.rejectPending(new Error('protocol.invalid_frame'))
        void this.close()
        return
      }
      if (response.ok === true) {
        if (!Object.hasOwn(response, 'result')) throw new Error('protocol.invalid_frame')
        this.resolvePending(response.result)
      } else if (response.ok === false) {
        this.rejectPending(new Error(errorCode(response)))
      } else {
        throw new Error('protocol.invalid_frame')
      }
    } catch {
      this.reassembler.reset()
      this.rejectPending(new Error('protocol.invalid_frame'))
      void this.close()
    }
  }

  private handleDisconnect(): void {
    if (this.closed) return
    this.closed = true
    this.connected = false
    this.reassembler.reset()
    this.rejectPending(new Error('transport.disconnected'))
    this.notifyDisconnect()
  }

  private ensureActive(): void {
    if (this.closed) throw new Error('transport.disconnected')
  }

  private notifyDisconnect(): void {
    if (this.disconnectNotified) return
    this.disconnectNotified = true
    this.onDisconnect()
  }

  private nextRequestId(): number {
    const requestId = this.nextRequestIdValue
    this.nextRequestIdValue =
      this.nextRequestIdValue === 0xffff_ffff ? 1 : this.nextRequestIdValue + 1
    return requestId
  }

  private resolvePending(result: unknown): void {
    const pending = this.pending
    if (!pending) return
    window.clearTimeout(pending.timer)
    this.pending = null
    pending.resolve(result)
  }

  private rejectPending(error: Error): void {
    const pending = this.pending
    if (!pending) return
    window.clearTimeout(pending.timer)
    this.pending = null
    pending.reject(error)
  }
}

type CborParam =
  | null
  | boolean
  | number
  | string
  | Uint8Array
  | CborParam[]
  | { [key: string]: CborParam }
interface PendingRequest {
  requestId: number
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: number
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('protocol.invalid_frame')
  return value as Record<string, unknown>
}

function errorCode(response: Record<string, unknown>): string {
  const error = asRecord(response.error)
  if (typeof error.code !== 'string' || typeof error.retryable !== 'boolean')
    throw new Error('protocol.invalid_frame')
  return error.code
}
