import { describe, expect, it } from 'vitest'
import {
  reserveLoopbackPort,
  runCommand,
  startManagedProcess,
  stopManagedProcess,
} from '../../../src/acceptance/production/process'

describe('production acceptance process management', () => {
  it('runs commands without a shell and reports non-zero exits', async () => {
    await expect(
      runCommand(process.execPath, ['-e', 'process.exit(0)'], { cwd: process.cwd() }),
    ).resolves.toMatchObject({ code: 0 })
    await expect(
      runCommand(process.execPath, ['-e', 'process.exit(7)'], { cwd: process.cwd() }),
    ).rejects.toThrow(/exit 7/)
  })

  it('owns and stops only the child it started', async () => {
    const child = startManagedProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      cwd: process.cwd(),
      env: process.env,
    })
    expect(child.pid).toBeTypeOf('number')
    await stopManagedProcess(child, 1_000)
    expect(child.exitCode ?? child.signalCode).not.toBeNull()
  })

  it('reserves an available loopback port', async () => {
    const port = await reserveLoopbackPort()
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThanOrEqual(65535)
  })
})
