import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { probeDaemonStatus, readDeploymentRuntimeState } from '../src/cli/shared'
import {
  clearDaemonRuntimeState,
  daemonRuntimeStatePath,
  parseDaemonRuntimeState,
  readDaemonRuntimeState,
  shouldPublishDaemonRuntimeState,
  writeDaemonRuntimeState,
} from '../src/daemon-runtime-state'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'beecodeai-runtime-state-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('daemon runtime state file', () => {
  it('round-trips through an atomic publish and read', () => {
    const path = daemonRuntimeStatePath(tempDir())
    const state = {
      port: 40123,
      instanceId: 'inst-1',
      pid: 42,
      buildId: '2026',
      startedAt: 123,
    }
    writeDaemonRuntimeState(path, state)
    expect(readDaemonRuntimeState(path)).toEqual(state)
  })

  it('treats missing, malformed, or incomplete files as unavailable', () => {
    const dir = tempDir()
    const path = daemonRuntimeStatePath(dir)
    expect(readDaemonRuntimeState(path)).toBeNull()
    writeFileSync(path, 'not json')
    expect(readDaemonRuntimeState(path)).toBeNull()
    expect(parseDaemonRuntimeState({ port: 0 })).toBeNull()
    expect(parseDaemonRuntimeState({ port: 40000 })).toBeNull()
    expect(parseDaemonRuntimeState({ port: 40000, instanceId: 'x' })).toBeNull()
  })

  it('clears only when the published instanceId still matches', () => {
    const path = daemonRuntimeStatePath(tempDir())
    const state = {
      port: 40123,
      instanceId: 'inst-new',
      pid: 2,
      buildId: 'b',
      startedAt: 1,
    }
    writeDaemonRuntimeState(path, state)
    clearDaemonRuntimeState(path, 'inst-old')
    expect(readDaemonRuntimeState(path)).toEqual(state)
    clearDaemonRuntimeState(path, 'inst-new')
    expect(readDaemonRuntimeState(path)).toBeNull()
  })

  it('reads the deployment data root runtime state via the CLI helper', () => {
    const home = tempDir()
    const path = daemonRuntimeStatePath(join(home, '.beecodeai-v7'))
    writeDaemonRuntimeState(path, {
      port: 40555,
      instanceId: 'inst-7',
      pid: 7,
      buildId: 'b7',
      startedAt: 1,
    })
    expect(readDeploymentRuntimeState('v7', home)?.port).toBe(40555)
    expect(readDeploymentRuntimeState('v6', home)).toBeNull()
  })
})

describe('probeDaemonStatus', () => {
  it('probes an explicit port without reading runtime state', async () => {
    const calls: string[] = []
    const result = await probeDaemonStatus({
      explicitPort: 41234,
      deployment: 'v6',
      home: tempDir(),
      fetchImpl: async (input) => {
        calls.push(String(input))
        return Response.json({ instanceId: 'anything' })
      },
    })

    expect(result).toEqual({ body: { instanceId: 'anything' }, port: 41234, source: 'explicit' })
    expect(calls).toEqual(['http://127.0.0.1:41234/api/daemon/status'])
  })

  it('uses the published runtime port and rejects an instanceId mismatch', async () => {
    const home = tempDir()
    writeDaemonRuntimeState(daemonRuntimeStatePath(join(home, '.beecodeai-v6')), {
      port: 42000,
      instanceId: 'inst-live',
      pid: 1,
      buildId: 'b',
      startedAt: 0,
    })

    const matched = await probeDaemonStatus({
      deployment: 'v6',
      home,
      fetchImpl: async () => Response.json({ instanceId: 'inst-live' }),
    })
    expect(matched?.port).toBe(42000)
    expect(matched?.source).toBe('runtime-state')

    const mismatched = await probeDaemonStatus({
      deployment: 'v6',
      home,
      fetchImpl: async () => Response.json({ instanceId: 'inst-old' }),
    })
    expect(mismatched).toBeNull()
  })

  it('returns null without a published port or when the probe fails', async () => {
    const home = tempDir()
    let called = false
    const none = await probeDaemonStatus({
      deployment: 'v6',
      home,
      fetchImpl: async () => {
        called = true
        return Response.json({})
      },
    })
    expect(none).toBeNull()
    expect(called).toBe(false)

    const failed = await probeDaemonStatus({
      explicitPort: 41234,
      deployment: 'v6',
      home,
      fetchImpl: async () => new Response('x', { status: 503 }),
    })
    expect(failed).toBeNull()
  })
})

describe('runtime state self-heal', () => {
  const own = {
    port: 40123,
    instanceId: 'inst-current',
    pid: 100,
    buildId: '20261215000000-aaaaaaaaaaaa',
    startedAt: 1,
  }

  it('文件缺失或损坏时重写', () => {
    expect(
      shouldPublishDaemonRuntimeState({ current: null, own, isProcessAlive: () => true }),
    ).toBe(true)
  })

  it('同实例但端口错误时重写', () => {
    expect(
      shouldPublishDaemonRuntimeState({
        current: { ...own, port: 1 },
        own,
        isProcessAlive: () => true,
      }),
    ).toBe(true)
  })

  it('同实例且事实一致时不写', () => {
    expect(
      shouldPublishDaemonRuntimeState({ current: { ...own }, own, isProcessAlive: () => true }),
    ).toBe(false)
  })

  it('不同实例且对方仍存活时让出，不抢文件', () => {
    expect(
      shouldPublishDaemonRuntimeState({
        current: { ...own, instanceId: 'inst-other', pid: 200 },
        own,
        isProcessAlive: (pid) => pid === 200,
      }),
    ).toBe(false)
  })

  it('不同实例但对方已退出时视为残留，重写', () => {
    expect(
      shouldPublishDaemonRuntimeState({
        current: { ...own, instanceId: 'inst-other', pid: 200 },
        own,
        isProcessAlive: () => false,
      }),
    ).toBe(true)
  })
})
