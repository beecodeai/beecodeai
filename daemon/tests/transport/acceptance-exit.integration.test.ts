import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

let child: ChildProcess | undefined

afterEach(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGKILL')
  await once(child, 'exit')
})

async function waitForPort(process: ChildProcess): Promise<number> {
  let stdout = ''
  let stderr = ''
  process.stdout?.setEncoding('utf8')
  process.stderr?.setEncoding('utf8')
  process.stderr?.on('data', (chunk: string) => {
    stderr += chunk
  })
  return await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error(`acceptance Daemon start timed out: ${stderr}`)),
      5_000,
    )
    process.stdout?.on('data', (chunk: string) => {
      stdout += chunk
      const match = /ACCEPTANCE_DAEMON_READY (\d+)/.exec(stdout)
      if (!match) return
      clearTimeout(timeout)
      resolve(Number(match[1]))
    })
    process.once('exit', (code, signal) => {
      clearTimeout(timeout)
      reject(new Error(`acceptance Daemon exited before ready: code=${code} signal=${signal}`))
    })
  })
}

describe('acceptance Daemon abnormal exit transport', () => {
  it('delivers the complete acknowledgement before exiting non-zero', async () => {
    const fixture = fileURLToPath(new URL('../fixtures/acceptance-daemon-exit.ts', import.meta.url))
    child = spawn(process.execPath, [fixture], { stdio: ['ignore', 'pipe', 'pipe'] })
    const port = await waitForPort(child)

    const response = await fetch(`http://127.0.0.1:${port}/api/daemon/acceptance/terminateSelf`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ computerId: 41, daemonInstanceId: 'daemon-instance-1' }),
    })
    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toEqual({
      status: 'scheduled',
      computerId: 41,
      daemonInstanceId: 'daemon-instance-1',
      exitCode: 1,
    })

    const [code, signal] = (await once(child, 'exit')) as [number | null, NodeJS.Signals | null]
    expect({ code, signal }).toEqual({ code: 1, signal: null })
  }, 10_000)
})
