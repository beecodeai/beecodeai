import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeComputerConfigAtomic } from '../src/computer/config'
import { ComputerControlPlane } from '../src/computer/control-plane'

const computerToken = '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timeout')
}

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe('ComputerControlPlane', () => {
  it('does not register before listenerReady and exposes config/register snapshots', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'control-plane-'))
    tempDirs.push(dir)
    const path = join(dir, 'computer.json')
    await writeComputerConfigAtomic(path, {
      computerId: 859458,
      serverUrl: 'http://127.0.0.1:1',
      computerToken,
    })
    const client = vi.fn(async () => ({
      kind: 'success' as const,
      computerId: 859458,
      daemonUrl: 'http://127.0.0.1:19628',
    }))
    const onRegistered = vi.fn()
    const plane = new ComputerControlPlane({
      configPath: path,
      instanceId: 'instance-current',
      client,
      stopRuntimes: async () => [],
      onRegistered,
    })
    await plane.start()
    expect(client).not.toHaveBeenCalled()
    plane.listenerReady(19628)
    await waitFor(() => plane.snapshot().register.state === 'registered')
    expect(onRegistered).toHaveBeenCalledWith('http://127.0.0.1:19628')
    expect(plane.snapshot()).toMatchObject({
      configuration: { valid: true, computerId: 859458 },
      register: { state: 'registered' },
    })
    plane.markSuperseded()
    expect(plane.snapshot().register).toMatchObject({
      state: 'superseded',
      last_error: { code: 'DaemonInstanceSuperseded' },
    })
    await plane.stop()
  })

  it('reads configuration once and applies a changed file only after a new process start', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'control-plane-static-'))
    tempDirs.push(dir)
    const path = join(dir, 'computer.json')
    await writeComputerConfigAtomic(path, {
      computerId: 859458,
      serverUrl: 'https://first.example.com',
      computerToken,
    })
    const firstClient = vi.fn(async () => ({
      kind: 'success' as const,
      computerId: 859458,
      daemonUrl: 'http://127.0.0.1:9690',
    }))
    const plane = new ComputerControlPlane({
      configPath: path,
      instanceId: 'instance-first',
      client: firstClient,
      stopRuntimes: async () => [],
    })
    await plane.start()
    plane.listenerReady(9690)
    await waitFor(() => plane.snapshot().register.state === 'registered')
    await writeComputerConfigAtomic(path, {
      computerId: 872965,
      serverUrl: 'https://second.example.com',
      computerToken: '872965.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(firstClient).toHaveBeenCalledOnce()
    expect(plane.configurationSnapshot()).toMatchObject({
      valid: true,
      config: { computerId: 859458, serverUrl: 'https://first.example.com', computerToken },
    })
    await plane.stop()

    const secondClient = vi.fn(async () => ({
      kind: 'success' as const,
      computerId: 872965,
      daemonUrl: 'http://127.0.0.1:9690',
    }))
    const restarted = new ComputerControlPlane({
      configPath: path,
      instanceId: 'instance-second',
      client: secondClient,
      stopRuntimes: async () => [],
    })
    await restarted.start()
    restarted.listenerReady(9690)
    await waitFor(() => restarted.snapshot().register.state === 'registered')
    expect(secondClient.mock.calls[0]?.[0]).toEqual({
      computerId: 872965,
      serverUrl: 'https://second.example.com',
      computerToken: '872965.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
    })
    await restarted.stop()
  })

  it('keeps a missing configuration diagnosable without starting a watcher', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'control-plane-missing-'))
    tempDirs.push(dir)
    const client = vi.fn()
    const plane = new ComputerControlPlane({
      configPath: join(dir, 'missing.json'),
      instanceId: 'instance-current',
      client,
      stopRuntimes: async () => [],
    })
    await plane.start()
    plane.listenerReady(9690)
    expect(plane.snapshot()).toMatchObject({
      configuration: { valid: false, computerId: null, serverUrl: null },
      register: { state: 'configuration_error' },
    })
    expect(client).not.toHaveBeenCalled()
    await plane.stop()
  })
})
