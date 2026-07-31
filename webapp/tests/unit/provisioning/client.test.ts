import { gzipSync } from 'fflate'
import { describe, expect, it, vi } from 'vitest'
import type { BleTransport } from '@/features/provisioning/ble/transport'
import { PROVISIONING_GATT } from '@/features/provisioning/ble/transport'
import { decodeCbor, encodeCanonicalCbor } from '@/features/provisioning/protocol/cbor'
import { ProvisioningClient } from '@/features/provisioning/protocol/client'
import { encodeFrames, FRAME_KIND } from '@/features/provisioning/protocol/frame'

describe('ProvisioningClient', () => {
  it('stops bonding when its reserved admission budget is exhausted', async () => {
    vi.useFakeTimers()
    let now = 0
    let resolveBond: (() => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn().mockImplementation(async () => {
        now = 9_000
      }),
      createBond: vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveBond = resolve
          }),
      ),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const onDisconnect = vi.fn()
    const client = new ProvisioningClient(transport, 'ephemeral', onDisconnect, () => now)
    const admission = client.connectAndAdmit().catch((error: Error) => error)

    try {
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(8_000)

      expect(transport.createBond).toHaveBeenCalledWith('ephemeral', { timeout: 8_000 })
      expect(transport.disconnect).toHaveBeenCalledTimes(1)
      expect(transport.unsubscribe).not.toHaveBeenCalled()
      expect(transport.subscribe).not.toHaveBeenCalled()
      await expect(admission).resolves.toMatchObject({ message: 'transport.pairing_required' })
      resolveBond?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.subscribe).not.toHaveBeenCalled()
      expect(transport.disconnect).toHaveBeenCalledTimes(1)
    } finally {
      await client.close()
      vi.useRealTimers()
    }
  })

  it('reserves session admission time when deriving the bond timeout from the total budget', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    let now = 0
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn().mockImplementation(async () => {
        now = 9_000
      }),
      createBond: vi.fn().mockImplementation(async () => {
        now = 14_000
      }),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockResolvedValue(23),
      write: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockImplementation(async (_id, _characteristic, callback) => {
        onResponse = callback
      }),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const onDisconnect = vi.fn()
    const client = new ProvisioningClient(transport, 'ephemeral', onDisconnect, () => now)

    const admission = client.connectAndAdmit()
    await vi.waitFor(() =>
      expect(transport.createBond).toHaveBeenCalledWith('ephemeral', { timeout: 8_000 }),
    )
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })

    await expect(admission).resolves.toEqual({ hostname: 'fixture-host' })
  })

  it('uses the actual remaining admission budget for session.open', async () => {
    vi.useFakeTimers()
    let now = 0
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn().mockImplementation(async () => {
        now = 9_000
      }),
      createBond: vi.fn().mockImplementation(async () => {
        now = 16_000
      }),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockImplementation(async () => {
        now = 19_000
        return 23
      }),
      write: vi.fn().mockResolvedValue(undefined),
      subscribe: vi.fn().mockImplementation(async (_id, _characteristic, callback) => {
        now = 18_000
        onResponse = callback
      }),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const onDisconnect = vi.fn()
    const client = new ProvisioningClient(transport, 'ephemeral', onDisconnect, () => now)
    const admission = client.connectAndAdmit().catch((error: Error) => error)

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.createBond).toHaveBeenCalledWith('ephemeral', { timeout: 8_000 })
      await vi.advanceTimersByTimeAsync(5_999)
      expect(transport.disconnect).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      await expect(admission).resolves.toMatchObject({ message: 'transport.timeout' })
      expect(transport.disconnect).toHaveBeenCalledTimes(1)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      respond(onResponse!, 1, { accepted: true, device: { hostname: 'late-host' } })
      expect(transport.disconnect).toHaveBeenCalledTimes(1)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      await expect(client.request('device.status', {})).rejects.toThrow('transport.disconnected')
    } finally {
      await client.close()
      vi.useRealTimers()
    }
  })

  it('does not enter session.open when notification setup consumes its reserved window', async () => {
    vi.useFakeTimers()
    let now = 0
    let resolveSubscribe: (() => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn().mockImplementation(async () => {
        now = 9_000
      }),
      createBond: vi.fn().mockImplementation(async () => {
        now = 17_000
      }),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveSubscribe = resolve
          }),
      ),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn(), () => now)
    const admission = client.connectAndAdmit().catch((error: Error) => error)

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.subscribe).toHaveBeenCalledTimes(1)
      now = 19_000
      await vi.advanceTimersByTimeAsync(2_000)

      expect(transport.disconnect).toHaveBeenCalledTimes(1)
      await expect(admission).resolves.toMatchObject({ message: 'transport.timeout' })
      expect(transport.getMtu).not.toHaveBeenCalled()
      expect(transport.write).not.toHaveBeenCalled()
      resolveSubscribe?.()
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.write).not.toHaveBeenCalled()
    } finally {
      await client.close()
      vi.useRealTimers()
    }
  })

  it('does not enter session.open when MTU setup consumes its reserved window', async () => {
    vi.useFakeTimers()
    let now = 0
    let resolveMtu: ((mtu: number) => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn().mockImplementation(async () => {
        now = 9_000
      }),
      createBond: vi.fn().mockImplementation(async () => {
        now = 17_000
      }),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn().mockImplementation(
        () =>
          new Promise<number>((resolve) => {
            resolveMtu = resolve
          }),
      ),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn(), () => now)
    const admission = client.connectAndAdmit().catch((error: Error) => error)

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.getMtu).toHaveBeenCalledTimes(1)
      now = 19_000
      await vi.advanceTimersByTimeAsync(2_000)

      expect(transport.disconnect).toHaveBeenCalledTimes(1)
      await expect(admission).resolves.toMatchObject({ message: 'transport.timeout' })
      expect(transport.write).not.toHaveBeenCalled()
      resolveMtu?.(23)
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.write).not.toHaveBeenCalled()
    } finally {
      await client.close()
      vi.useRealTimers()
    }
  })

  it('does not write a later session.open frame after the admission deadline closes it', async () => {
    vi.useFakeTimers()
    let resolveFirstWrite: (() => void) | undefined
    const write = vi.fn().mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          resolveFirstWrite = resolve
        }),
    )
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
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const onDisconnect = vi.fn()
    const client = new ProvisioningClient(transport, 'ephemeral', onDisconnect, () => 0)
    const admission = client.connectAndAdmit().catch((error: Error) => error)

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(write).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(25_000)
      await expect(admission).resolves.toMatchObject({ message: 'transport.timeout' })

      resolveFirstWrite?.()
      await vi.advanceTimersByTimeAsync(0)

      expect(write).toHaveBeenCalledTimes(1)
      expect(transport.disconnect).toHaveBeenCalledTimes(1)
      expect(onDisconnect).toHaveBeenCalledTimes(1)
      await expect(client.request('device.status', {})).rejects.toThrow('transport.disconnected')
    } finally {
      await client.close()
      vi.useRealTimers()
    }
  })

  it('retires a late notification subscription after the admission deadline', async () => {
    vi.useFakeTimers()
    let resolveSubscribe: (() => void) | undefined
    const onDisconnect = vi.fn()
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn(),
      createBond: vi.fn(),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveSubscribe = resolve
          }),
      ),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', onDisconnect, () => 0)
    const admission = client.connectAndAdmit().catch((error: Error) => error)

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(transport.subscribe).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(25_000)
      await expect(admission).resolves.toMatchObject({ message: 'transport.timeout' })
      resolveSubscribe?.()
      await vi.advanceTimersByTimeAsync(0)

      expect(transport.unsubscribe).not.toHaveBeenCalled()
      expect(transport.getMtu).not.toHaveBeenCalled()
      expect(transport.write).not.toHaveBeenCalled()
      expect(onDisconnect).toHaveBeenCalledTimes(1)
    } finally {
      await client.close()
      vi.useRealTimers()
    }
  })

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

  it('decodes a gzip CBOR response before resolving device.system_info', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport = transportFor(onResponse, vi.fn().mockResolvedValue(undefined), (callback) => {
      onResponse = callback
    })
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const systemInfo = client.request('device.system_info', {})
    const compressed = Uint8Array.from([
      31, 139, 8, 0, 0, 0, 0, 0, 0, 3, 91, 148, 86, 92, 89, 92, 146, 154, 187, 48, 43, 191, 56, 190,
      44, 181, 168, 56, 51, 63, 47, 213, 200, 76, 207, 192, 36, 175, 56, 57, 35, 53, 55, 17, 38,
      200, 8, 0, 177, 82, 96, 128, 42, 0, 0, 0,
    ])
    respondEnvelope(onResponse!, 2, { encoding: 'gzip', result: compressed })

    await expect(systemInfo).resolves.toEqual({
      schema_version: 1,
      system: { os_version: '26.04' },
    })
    expect(() => decodeCbor(compressed)).toThrow('protocol.invalid_frame')
  })

  it('accepts complete system information larger than the BLE message limit after decompression', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport = transportFor(onResponse, vi.fn().mockResolvedValue(undefined), (callback) => {
      onResponse = callback
    })
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const systemInfo = client.request('device.system_info', {})
    const result = { system: { diagnostics: 'x'.repeat(4_096) } }
    respondEnvelope(onResponse!, 2, {
      encoding: 'gzip',
      result: gzipSync(encodeCanonicalCbor(result)),
    })

    await expect(systemInfo).resolves.toEqual(result)
  })

  it('closes the protocol session when gzip output exceeds the bounded system-info limit', async () => {
    let onResponse: ((value: Uint8Array) => void) | undefined
    const transport = transportFor(onResponse, vi.fn().mockResolvedValue(undefined), (callback) => {
      onResponse = callback
    })
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())
    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.write).toHaveBeenCalled())
    respond(onResponse!, 1, { accepted: true, device: { hostname: 'fixture-host' } })
    await admission

    const systemInfo = client.request('device.system_info', {})
    respondEnvelope(onResponse!, 2, {
      encoding: 'gzip',
      result: gzipSync(encodeCanonicalCbor({ oversized: 'x'.repeat(70_000) })),
    })

    await expect(systemInfo).rejects.toThrow('protocol.invalid_frame')
    await vi.waitFor(() => expect(transport.disconnect).toHaveBeenCalledWith('ephemeral'))
    await expect(client.request('device.status', {})).rejects.toThrow('transport.disconnected')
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

  it('retires a late bond completion after a native disconnect', async () => {
    let onDisconnect: (() => void) | undefined
    let resolveBond: (() => void) | undefined
    const transport: BleTransport = {
      initialize: vi.fn(),
      isEnabled: vi.fn(),
      scan: vi.fn(),
      stopScan: vi.fn(),
      connect: vi.fn().mockImplementation(async (_id, callback) => {
        onDisconnect = callback
      }),
      createBond: vi.fn().mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            resolveBond = resolve
          }),
      ),
      disconnect: vi.fn().mockResolvedValue(undefined),
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn())

    const admission = client.connectAndAdmit()
    await vi.waitFor(() => expect(transport.createBond).toHaveBeenCalled())
    onDisconnect?.()
    resolveBond?.()

    await expect(admission).rejects.toThrow('transport.disconnected')
    expect(transport.subscribe).not.toHaveBeenCalled()
    expect(transport.write).not.toHaveBeenCalled()
  })

  it('closes once and retires a late connection when the admission deadline expires', async () => {
    vi.useFakeTimers()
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
      getMtu: vi.fn(),
      write: vi.fn(),
      subscribe: vi.fn(),
      unsubscribe: vi.fn().mockResolvedValue(undefined),
    }
    const client = new ProvisioningClient(transport, 'ephemeral', vi.fn(), () => 0)
    const admission = client.connectAndAdmit()
    const outcome = admission.catch((error: Error) => error)

    await vi.advanceTimersByTimeAsync(25_000)
    await expect(outcome).resolves.toMatchObject({ message: 'transport.timeout' })
    expect(transport.disconnect).toHaveBeenCalledTimes(1)
    resolveConnect?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(transport.createBond).not.toHaveBeenCalled()
    expect(transport.disconnect).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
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
    expect(transport.unsubscribe).toHaveBeenCalledWith('ephemeral', PROVISIONING_GATT.response)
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

function respondEnvelope(
  callback: (value: Uint8Array) => void,
  requestId: number,
  fields: Record<string, unknown>,
): void {
  const response = encodeCanonicalCbor({
    protocol_major: 1,
    request_id: requestId,
    ok: true,
    ...fields,
  })
  for (const frame of encodeFrames({
    kind: FRAME_KIND.response,
    requestId,
    payload: response,
    maxPayloadBytes: 20,
  }))
    callback(frame)
}
