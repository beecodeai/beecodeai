import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

let child: ChildProcess | undefined

afterEach(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGKILL')
  await once(child, 'exit')
})

describe('managed Runtime Worker bootstrap process', () => {
  it('attaches and execs the formal Worker with the same PID before bootstrap config is released', async () => {
    const callbacks: Array<{
      path: string
      body: { sessionId: string; pid: number; port?: number }
    }> = []
    let bootstrapResponse: ServerResponse | undefined
    let resolveBootstrap!: (port: number) => void
    const bootstrapped = new Promise<number>((resolve) => {
      resolveBootstrap = resolve
    })
    const daemon = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        sessionId: string
        pid: number
        port?: number
      }
      callbacks.push({ path: request.url!, body })
      if (request.url === '/api/daemon/runtimeWorker/attach') {
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end('null')
        return
      }
      if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
        bootstrapResponse = response
        resolveBootstrap(body.port!)
      }
    })
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
    const daemonPort = (daemon.address() as AddressInfo).port
    const gateEntry = fileURLToPath(
      new URL('../../../src/runtime/worker/worker-gate-entry.ts', import.meta.url),
    )
    const workerEntry = fileURLToPath(
      new URL('../../../src/runtime/worker/worker-entry.ts', import.meta.url),
    )
    child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        gateEntry,
        '--session-id',
        'bootstrap-process-test',
        '--daemon-url',
        `http://127.0.0.1:${daemonPort}`,
        '--',
        process.execPath,
        '--import',
        'tsx',
        workerEntry,
        '--session-id',
        'bootstrap-process-test',
        '--daemon-url',
        `http://127.0.0.1:${daemonPort}`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: false },
    )
    const stderr: Buffer[] = []
    child.stderr?.on('data', (chunk) => stderr.push(Buffer.from(chunk)))

    const port = await Promise.race([
      bootstrapped,
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () => reject(new Error(`worker bootstrap timeout: ${Buffer.concat(stderr)}`)),
          5_000,
        ),
      ),
    ])
    const pid = child.pid!
    expect(callbacks).toEqual([
      {
        path: '/api/daemon/runtimeWorker/attach',
        body: { sessionId: 'bootstrap-process-test', pid },
      },
      {
        path: '/api/daemon/runtimeWorker/bootstrap',
        body: { sessionId: 'bootstrap-process-test', pid, port },
      },
    ])
    const commandLine = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')
    expect(commandLine).toContain(workerEntry)
    expect(commandLine).not.toContain(gateEntry)

    const beforeConfig = await fetch(`http://127.0.0.1:${port}/api/worker/input`, {
      method: 'POST',
    })
    expect(beforeConfig.status).toBe(409)

    child.kill('SIGKILL')
    await once(child, 'exit')
    bootstrapResponse?.destroy()
    await expect(readFile(`/proc/${pid}/stat`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      fetch(`http://127.0.0.1:${port}/api/worker/input`, { method: 'POST' }),
    ).rejects.toThrow()
    await new Promise<void>((resolve, reject) =>
      daemon.close((error) => (error ? reject(error) : resolve())),
    )
  }, 10_000)
})
