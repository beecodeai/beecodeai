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

async function importEntry(env: string, port?: string) {
  vi.resetModules()
  vi.stubEnv('BEECODEAI_ENV', env)
  if (port === undefined) delete process.env.PORT
  else vi.stubEnv('PORT', port)
  await import('../src/index')
  return mocks.daemonOptions.mock.calls.at(-1)?.[0]
}

describe('daemon direct-entry listener port contract', () => {
  beforeEach(() => {
    mocks.daemonOptions.mockClear()
    mocks.runDaemonProcess.mockClear()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    process.stdout.write = originalStdoutWrite
  })

  it('keeps the production v6 listener fixed at 9690 even when PORT is set', async () => {
    await expect(importEntry('v6', '32101')).resolves.toEqual({ port: 9690, host: '0.0.0.0' })
  })

  it('keeps the development default at 9628 and accepts a development PORT override', async () => {
    await expect(importEntry('dev')).resolves.toEqual({ port: 9628, host: '0.0.0.0' })
    await expect(importEntry('dev', '32102')).resolves.toEqual({ port: 32102, host: '0.0.0.0' })
  })

  it.each(['acceptance', 'test'])('uses PORT for the %s direct entry', async (env) => {
    await expect(importEntry(env, '32103')).resolves.toEqual({ port: 32103, host: '0.0.0.0' })
  })
})
