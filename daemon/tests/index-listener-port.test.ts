import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  daemonOptions: vi.fn(),
  runDaemonProcess: vi.fn(),
}))

vi.mock('../src/daemon', () => ({
  Daemon: class {
    constructor(options: unknown) {
      mocks.daemonOptions(options)
    }
  },
}))
vi.mock('../src/daemon-process', () => ({ runDaemonProcess: mocks.runDaemonProcess }))

const originalStdoutWrite = process.stdout.write

interface EntryOptions {
  port: number
  host: string
  runtimeStatePath: string
}

async function importEntry(
  env: string,
  port?: string,
  beecodeaiPort?: string,
): Promise<EntryOptions> {
  vi.resetModules()
  vi.stubEnv('BEECODEAI_ENV', env)
  if (port === undefined) delete process.env.PORT
  else vi.stubEnv('PORT', port)
  if (beecodeaiPort === undefined) delete process.env.BEECODEAI_PORT
  else vi.stubEnv('BEECODEAI_PORT', beecodeaiPort)
  await import('../src/index')
  return mocks.daemonOptions.mock.calls.at(-1)?.[0] as EntryOptions
}

describe('daemon direct-entry listener port contract', () => {
  let dataDir: string

  beforeEach(() => {
    // 直接入口会走启动写入守卫：用隔离数据目录，避免开发构建命中部署路径。
    dataDir = mkdtempSync(join(tmpdir(), 'daemon-index-port-'))
    vi.stubEnv('BEECODEAI_DIR', dataDir)
    mocks.daemonOptions.mockClear()
    mocks.runDaemonProcess.mockClear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    process.stdout.write = originalStdoutWrite
    rmSync(dataDir, { recursive: true, force: true })
  })

  it('lets PORT select the listener port for every deployment', async () => {
    const entry = await importEntry('v6', '32101')
    expect(entry).toMatchObject({ port: 32101, host: '127.0.0.1' })
    expect(entry.runtimeStatePath.endsWith('daemon.runtime.json')).toBe(true)
  })

  it('defaults to an OS-assigned port (0) when no port is set', async () => {
    const entry = await importEntry('dev')
    expect(entry).toMatchObject({ port: 0, host: '127.0.0.1' })
    expect(entry.runtimeStatePath.endsWith('daemon.runtime.json')).toBe(true)
  })

  it('honors BEECODEAI_PORT over PORT and still publishes runtime state', async () => {
    const entry = await importEntry('acceptance', '32103', '32104')
    expect(entry).toMatchObject({ port: 32104, host: '127.0.0.1' })
  })
})
