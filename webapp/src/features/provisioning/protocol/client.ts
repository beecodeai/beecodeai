import { Gunzip } from 'fflate'
import type { BleTransport } from '../ble/transport'
import { PROVISIONING_GATT } from '../ble/transport'
import { decodeCbor, encodeCanonicalCbor } from './cbor'
import { decodeFrame, encodeFrames, FRAME_KIND, FrameReassembler } from './frame'

const PROTOCOL_MAJOR = 1
// The device rejects session.open after 30 seconds from GATT connection. Keep
// five seconds for scheduling and plugin latency, then reserve the last eight
// seconds of our budget for notification setup and the admission exchange.
const ADMISSION_DEADLINE_MS = 25_000
const SUBSCRIBE_RESERVE_MS = 2_000
const SESSION_OPEN_RESERVE_MS = 6_000
const POST_BOND_RESERVE_MS = SUBSCRIBE_RESERVE_MS + SESSION_OPEN_RESERVE_MS
const MAX_SYSTEM_INFO_BYTES = 64 * 1_024

export class ProvisioningClient {
  readonly transport: BleTransport
  readonly connectionId: string
  readonly onDisconnect: () => void
  private readonly now: () => number
  private mtuPayloadSize = 20
  private nextRequestIdValue = 1
  private pending: PendingRequest | null = null
  private reassembler = new FrameReassembler(FRAME_KIND.response)
  private retiredRequestIds = new Set<number>()
  private connected = false
  private subscribed = false
  private enabledNotificationsStarted = false
  private closed = false
  private disconnectNotified = false

  constructor(
    transport: BleTransport,
    connectionId: string,
    onDisconnect: () => void,
    now: () => number = () => performance.now(),
  ) {
    this.transport = transport
    this.connectionId = connectionId
    this.onDisconnect = onDisconnect
    this.now = now
  }

  async connectAndAdmit(): Promise<Record<string, unknown>> {
    const deadline = this.now() + ADMISSION_DEADLINE_MS
    try {
      if (this.transport.startEnabledNotifications) {
        this.enabledNotificationsStarted = true
        await this.withAdmissionDeadline(
          () =>
            this.transport.startEnabledNotifications!((enabled) => {
              this.handleAdapterState(enabled)
            }),
          deadline,
        )
        this.ensureActive()
      }
      await this.withAdmissionDeadline(
        () => this.transport.connect(this.connectionId, () => this.handleDisconnect()),
        deadline,
      )
      this.ensureActive()
      this.connected = true
      const bond = this.bondAdmissionBudget(deadline)
      await this.withAdmissionDeadline(
        () => this.transport.createBond(this.connectionId, { timeout: bond.timeout }),
        bond.deadline,
        'transport.pairing_required',
      )
      this.ensureActive()
      // Bond leaves a short setup window for the indication subscription and
      // MTU query.  Never spend the separate session.open reserve on either:
      // the device's admission timer is measured from GATT connection.
      const setupDeadline = this.setupAdmissionDeadline(deadline)
      await this.withAdmissionDeadline(
        () =>
          this.transport.subscribe(this.connectionId, PROVISIONING_GATT.response, (value) => {
            this.handleResponse(value)
          }),
        setupDeadline,
      )
      this.ensureActive()
      this.subscribed = true
      try {
        this.mtuPayloadSize = Math.max(
          20,
          Math.min(
            512,
            (await this.withAdmissionDeadline(
              () => this.transport.getMtu(this.connectionId),
              setupDeadline,
            )) - 3,
          ),
        )
      } catch (error) {
        if (error instanceof Error && error.message === 'transport.timeout') throw error
        this.mtuPayloadSize = 20
      }
      this.ensureActive()
      const result = await this.request(
        'session.open',
        { client: 'ubuntu-setup-app', version: 1 },
        this.remainingAdmissionBudget(deadline),
      )
      this.ensureActive()
      const admission = asRecord(result)
      if (admission.accepted !== true) throw new Error('protocol.unsupported')
      return asRecord(admission.device)
    } catch (error) {
      await this.close()
      throw error
    }
  }

  private remainingAdmissionBudget(deadline: number): number {
    const remaining = Math.floor(deadline - this.now())
    if (remaining <= 0) throw new Error('transport.timeout')
    return remaining
  }

  private bondAdmissionBudget(deadline: number): { deadline: number; timeout: number } {
    const now = this.now()
    const remaining = Math.floor(deadline - now)
    const timeout = remaining - POST_BOND_RESERVE_MS
    if (timeout <= 0) throw new Error('transport.timeout')
    return { timeout, deadline: now + timeout }
  }

  private setupAdmissionDeadline(deadline: number): number {
    const setupDeadline = deadline - SESSION_OPEN_RESERVE_MS
    this.remainingAdmissionBudget(setupDeadline)
    return setupDeadline
  }

  private async withAdmissionDeadline<T>(
    operation: () => Promise<T>,
    deadline: number,
    timeoutCode = 'transport.timeout',
  ): Promise<T> {
    const remaining = this.remainingAdmissionBudget(deadline)
    let timer: number | undefined
    try {
      return await Promise.race([
        operation(),
        new Promise<never>((_resolve, reject) => {
          timer = window.setTimeout(() => reject(new Error(timeoutCode)), remaining)
        }),
      ])
    } finally {
      if (timer !== undefined) window.clearTimeout(timer)
    }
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
    await this.stopEnabledNotifications()
    if (this.subscribed) {
      this.subscribed = false
      await this.transport
        .unsubscribe(this.connectionId, PROVISIONING_GATT.response)
        .catch(() => undefined)
    }
    await this.transport.disconnect(this.connectionId).catch(() => undefined)
  }

  private async writeFrames(frames: Uint8Array[]): Promise<void> {
    for (const frame of frames) {
      this.ensureActive()
      await this.transport.write(this.connectionId, PROVISIONING_GATT.request, frame)
      this.ensureActive()
    }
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
        this.resolvePending(decodeResponseResult(response))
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
    void this.stopEnabledNotifications()
  }

  private handleAdapterState(enabled: boolean): void {
    if (enabled || this.closed) return
    this.closed = true
    this.connected = false
    this.subscribed = false
    this.reassembler.reset()
    this.rejectPending(new Error('transport.disconnected'))
    // Android may tear down its Bluetooth service without delivering the GATT
    // disconnect callback. Start native cleanup immediately, before the
    // adapter finishes turning off, so the plugin cannot retain a stale GATT.
    void this.transport.disconnect(this.connectionId).catch(() => undefined)
    this.notifyDisconnect()
    void this.stopEnabledNotifications()
  }

  private async stopEnabledNotifications(): Promise<void> {
    if (!this.enabledNotificationsStarted) return
    this.enabledNotificationsStarted = false
    await this.transport.stopEnabledNotifications?.().catch(() => undefined)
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

function decodeResponseResult(response: Record<string, unknown>): unknown {
  if (!Object.hasOwn(response, 'encoding')) return response.result
  if (response.encoding !== 'gzip' || !(response.result instanceof Uint8Array)) {
    throw new Error('protocol.invalid_frame')
  }
  const chunks: Uint8Array[] = []
  let length = 0
  const gunzip = new Gunzip((chunk) => {
    length += chunk.byteLength
    if (length > MAX_SYSTEM_INFO_BYTES) throw new Error('protocol.invalid_frame')
    chunks.push(chunk)
  })
  try {
    gunzip.push(response.result, true)
  } catch {
    throw new Error('protocol.invalid_frame')
  }
  const decoded = new Uint8Array(length)
  let offset = 0
  for (const chunk of chunks) {
    decoded.set(chunk, offset)
    offset += chunk.byteLength
  }
  return decodeCbor(decoded)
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
