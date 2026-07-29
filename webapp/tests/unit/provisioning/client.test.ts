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
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockResolvedValue(23),
      write,
      subscribe: vi.fn().mockImplementation(async (_id, _characteristic, callback) => {
        onResponse = callback
      }),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(write).toHaveBeenCalled())
    const response = encodeCanonicalCbor({
      protocol_major: 1,
      request_id: 1,
      ok: true,
      result: { accepted: true, device: { hostname: 'fixture-host' } },
    })
    for (const frame of encodeFrames({
      kind: FRAME_KIND.response,
      requestId: 1,
      payload: response,
      maxPayloadBytes: 20,
    }))
      onResponse!(frame)

    await expect(admission).resolves.toEqual({ hostname: 'fixture-host' })
    expect(write).toHaveBeenCalledWith(
      'ephemeral',
      PROVISIONING_GATT.request,
      expect.any(Uint8Array),
    )
  })

  it('rejects a duplicate operation instead of interleaving requests', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn(),
      createBond: vi.fn(),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockResolvedValue(23),
      write: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockImplementation(async (_id, _characteristic, callback) => {
        onResponse = callback
      }),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const login = client
      .request('auth.login', { username: 'ubuntu', password: 'secret' })
      .catch((error: Error) => error)
    await expect(client.request('wifi.scan', {})).rejects.toThrow('control.busy')

    await client.close()
    await expect(login).resolves.toMatchObject({ message: 'transport.disconnected' })
  })

  it('does not continue admission after the session is closed during connection', async () => {
    let resolveConnect: (() => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveConnect = resolve
          }),
      ),
      createBond: vi.fn(),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockResolvedValue(23),
      write: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())

    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.connect).toHaveBeenCalled())
    await client.close()
    resolveConnect?.()

    await expect(admission).rejects.toThrow('transport.disconnected')
    expect(transport.createBond).not.toHaveBeenCalled()
    expect(transport.subscribe).not.toHaveBeenCalled()
    expect(transport.write).not.toHaveBeenCalled()
  })

  it('ends the BLE session when Wi-Fi connection does not return before its timeout', async () => {
    vi.useFakeTimers()
    let onResponse: ((value: Uint8Array) => void) | undefined
    const onDisconnect = vi.fn()
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn(),
      createBond: vi.fn(),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockResolvedValue(23),
      write: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockImplementation(async (_id, _characteristic, callback) => {
        onResponse = callback
      }),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', onDisconnect)
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const connectWifi = client
      .request('wifi.connect', { ssid: new Uint8Array([1]), passphrase: 'secret' }, 50_000)
      .catch((error: Error) => error)
    await vi.advanceTimersByTimeAsync(50_000)

    await expect(connectWifi).resolves.toMatchObject({ message: 'transport.timeout' })
    expect(transport.disconnect).toHaveBeenCalledWith('ephemeral')
    expect(onDisconnect).toHaveBeenCalledTimes(1)
    await expect(client.request('device.status', {})).rejects.toThrow('transport.disconnected')
    vi.useRealTimers()
  })

  it('closes an unusable session after a partial request write fails', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const write = vi.fn().mockResolvedValue(undefined)
    const transport = transportFor(onResponse, write, (callback) => {
      onResponse = callback
    })
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission
    write.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('link failed'))

    await expect(
      client.request('auth.login', { username: 'ubuntu', password: 'a long enough secret' }),
    ).rejects.toThrow('transport.disconnected')
    await vi.waitFor(() => expect(transport.disconnect).toHaveBeenCalledWith('ephemeral'))
    await expect(client.request('wifi.scan', {})).rejects.toThrow('transport.disconnected')
  })

  it('closes an unusable session after a response belongs to another request', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport = transportFor(onResponse, vi.fn().mockResolvedValue(undefined), (callback) => {
      onResponse = callback
    })
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const login = client.request('auth.login', { username: 'ubuntu', password: 'secret' })
    respond(onResponse!, 99, { authenticated: true })

    await expect(login).rejects.toThrow('protocol.invalid_frame')
    await vi.waitFor(() => expect(transport.disconnect).toHaveBeenCalledWith('ephemeral'))
    await expect(client.request('wifi.scan', {})).rejects.toThrow('transport.disconnected')
  })

  it('closes an unusable session after a malformed response envelope', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport = transportFor(onResponse, vi.fn().mockResolvedValue(undefined), (callback) => {
      onResponse = callback
    })
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const login = client.request('auth.login', { username: 'ubuntu', password: 'secret' })
    const malformed = encodeCanonicalCbor({
      protocol_major: 2,
      request_id: 2,
      ok: true,
      result: { authenticated: true },
    })
    for (const frame of encodeFrames({
      kind: FRAME_KIND.response,
      requestId: 2,
      payload: malformed,
      maxPayloadBytes: 20,
    }))
      onResponse!(frame)

    await expect(login).rejects.toThrow('protocol.invalid_frame')
    await vi.waitFor(() => expect(transport.disconnect).toHaveBeenCalledWith('ephemeral'))
  })

  it('closes an unusable session when a failed response omits retryable', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport = transportFor(onResponse, vi.fn().mockResolvedValue(undefined), (callback) => {
      onResponse = callback
    })
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const login = client.request('auth.login', { username: 'ubuntu', password: 'secret' })
    const malformed = encodeCanonicalCbor({
      protocol_major: 1,
      request_id: 2,
      ok: false,
      error: { code: 'auth.failed' },
    })
    for (const frame of encodeFrames({
      kind: FRAME_KIND.response,
      requestId: 2,
      payload: malformed,
      maxPayloadBytes: 20,
    }))
      onResponse!(frame)

    await expect(login).rejects.toThrow('protocol.invalid_frame')
    await vi.waitFor(() => expect(transport.disconnect).toHaveBeenCalledWith('ephemeral'))
  })
})

function transportFor(
  _callback: ((value: Uint8Array) => void) | undefined,
  write: ReturnType<typeof vi.fn>,
  subscribe: (callback: (value: Uint8Array) => void) => void,
): BleTransport {
  return {
    initialize: vi.fn(),
    isEnabled: vi.fn(),
    scan: vi.fn(),
    stopScan: vi.fn(),
    connect: vi.fn(),
    createBond: vi.fn(),
    disconnect: vi.fn().mockResolvedValue(undefined),
    getMtu: vi.fn().mockResolvedValue(23),
    write,
    subscribe: vi
      .fn()
      .mockImplementation(async (_id, _characteristic, callback) => subscribe(callback)),
    unsubscribe: vi.fn().mockResolvedValue(undefined),
  }
}

function respond(
  callback: (value: Uint8Array) => void,
  requestId: number,
  result: Record<string, unknown>,
): void {
  const response = encodeCanonicalCbor({
    protocol_major: 1,
    request_id: requestId,
    ok: true,
    result,
  })
  for (const frame of encodeFrames({
    kind: FRAME_KIND.response,
    requestId,
    payload: response,
    maxPayloadBytes: 20,
  }))
    callback(frame)
}
