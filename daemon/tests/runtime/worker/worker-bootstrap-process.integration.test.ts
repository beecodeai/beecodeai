import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer, type ServerResponse } from 'node:http'
import { type AddressInfo, connect } from 'node:net'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

let child: ChildProcess | undefined

afterEach(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGKILL')
  await once(child, 'exit')
})

describe('managed Runtime Worker bootstrap process', () => {
  it('loads Runtime verification help without evaluating Bun-only Worker modules', () => {
    const cliEntry = fileURLToPath(new URL('../../../dist/cli/index.js', import.meta.url))

    const output = execFileSync(
      process.execPath,
      [cliEntry, 'daemon', 'verify-runtime', '--help'],
      { encoding: 'utf8' },
    )

    expect(output).toContain('Usage: beecodeai daemon verify-runtime')
  })

  it('attaches the gate PID before execing the supervised Worker and releases bootstrap config', async () => {
    const callbacks: Array<{
      path: string
      body: { sessionId: string; workerInstanceId: string; pid?: number; port?: number }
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
        workerInstanceId: string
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
    const cliEntry = fileURLToPath(new URL('../../../dist/cli/index.js', import.meta.url))
    child = spawn(
      process.execPath,
      [
        cliEntry,
        '__internal',
        'worker-gate',
        '--session-id',
        '30556',
        '--worker-instance-id',
        'worker-instance-1',
        '--daemon-url',
        `http://127.0.0.1:${daemonPort}`,
        '--',
        process.execPath,
        cliEntry,
        '__internal',
        'worker',
        '--session-id',
        '30556',
        '--worker-instance-id',
        'worker-instance-1',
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
        body: { sessionId: 30556, workerInstanceId: 'worker-instance-1', pid },
      },
      {
        path: '/api/daemon/runtimeWorker/bootstrap',
        body: { sessionId: 30556, workerInstanceId: 'worker-instance-1', port },
      },
    ])
    const gateCommandLine = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0')
    expect(gateCommandLine).toContain(cliEntry)
    expect(gateCommandLine).toContain('__internal')
    expect(gateCommandLine).toContain('worker')
    expect(gateCommandLine).not.toContain('worker-gate')

    const beforeConfig = await fetch(`http://127.0.0.1:${port}/api/worker/input`, {
      method: 'POST',
    })
    expect(beforeConfig.status).toBe(400)

    child.kill('SIGTERM')
    await once(child, 'exit')
    bootstrapResponse?.destroy()
    await expect(readFile(`/proc/${pid}/stat`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(
      new Promise<void>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1')
        socket.once('connect', () => {
          socket.destroy()
          resolve()
        })
        socket.once('error', reject)
      }),
    ).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    await new Promise<void>((resolve, reject) =>
      daemon.close((error) => (error ? reject(error) : resolve())),
    )
  }, 10_000)
})
