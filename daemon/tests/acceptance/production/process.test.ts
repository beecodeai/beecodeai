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

  it('collects request facts only through the inherited audit fd', async () => {
    const facts: unknown[] = []
    const child = startManagedProcess(
      process.execPath,
      [
        '-e',
        `require('node:fs').writeSync(3, JSON.stringify({endpointRole:'server',requestId:'r1',method:'POST',path:'/api/test',status:200,at:1})+'\\n')`,
      ],
      { cwd: process.cwd(), env: {}, onRequestFact: (fact) => facts.push(fact) },
    )
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(facts).toEqual([
      {
        endpointRole: 'server',
        requestId: 'r1',
        method: 'POST',
        path: '/api/test',
        status: 200,
        at: 1,
      },
    ])
  })

  it('reserves an available loopback port', async () => {
    const port = await reserveLoopbackPort()
    expect(port).toBeGreaterThan(0)
    expect(port).toBeLessThanOrEqual(65535)
  })
})
