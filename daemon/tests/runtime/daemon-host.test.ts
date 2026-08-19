import { mkdirSync, rmSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { spawnDaemonHost } from '../../src/runtime/daemon-host'

describe('Windows daemon host', () => {
  it('starts the production daemon with the user environment and log streams', () => {
    mkdirSync('tmp', { recursive: true })
    const stdout = new PassThrough()
    const stderr = new PassThrough()
    const child = Object.assign(new PassThrough(), {
      stdout,
      stderr,
      killed: false,
      kill: vi.fn(() => true),
    })
    const spawnImpl = vi.fn(() => child)
    const host = spawnDaemonHost({
      executablePath: 'C:\\BeeCodeAI\\beecodeai.exe',
      logPath: 'tmp/daemon-host.log',
      spawnImpl: spawnImpl as never,
      env: { PATH: 'C:\\tools' },
    })

    expect(host).toBe(child)
    expect(spawnImpl).toHaveBeenCalledWith(
      'C:\\BeeCodeAI\\beecodeai.exe',
      ['daemon', 'run', '--port', '9690'],
      expect.objectContaining({
        env: expect.objectContaining({
          BEECODEAI_ENV: 'v6',
          BUN_FEATURE_FLAG_NO_ORPHANS: '1',
          PATH: 'C:\\tools',
        }),
      }),
    )
    child.emit('exit', 0, null)
    rmSync('tmp/daemon-host.log', { force: true })
  })
})
