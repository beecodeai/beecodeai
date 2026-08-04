import { type ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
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
  it('binds its own loopback port without loading a Runtime before /start and is reaped on SIGKILL', async () => {
    let resolveReady!: (port: number) => void
    const ready = new Promise<number>((resolve) => {
      resolveReady = resolve
    })
    const daemon = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        sessionId: string
        port: number
      }
      if (request.url === '/api/runtimeWorker/ready') resolveReady(body.port)
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('null')
    })
    await new Promise<void>((resolve) => daemon.listen(0, '127.0.0.1', resolve))
    const daemonPort = (daemon.address() as AddressInfo).port
    const entry = fileURLToPath(
      new URL('../../../src/runtime/worker/worker-entry.ts', import.meta.url),
    )
    child = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        entry,
        '--session-id',
        'bootstrap-process-test',
        '--daemon-url',
        `http://127.0.0.1:${daemonPort}`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], detached: false },
    )

    const port = await Promise.race([
      ready,
      new Promise<never>((_resolve, reject) =>
        setTimeout(() => reject(new Error('worker ready timeout')), 5_000),
      ),
    ])
    expect(port).toBeGreaterThan(0)
    const pid = child.pid
    expect(pid).toBeTypeOf('number')
    const children = await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')
    expect(children.trim()).toBe('')

    const beforeStart = await fetch(`http://127.0.0.1:${port}/input`, { method: 'POST' })
    expect(beforeStart.status).toBe(409)

    child.kill('SIGKILL')
    await once(child, 'exit')
    await expect(readFile(`/proc/${pid}/stat`, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(fetch(`http://127.0.0.1:${port}/input`, { method: 'POST' })).rejects.toThrow()
    await new Promise<void>((resolve, reject) =>
      daemon.close((error) => (error ? reject(error) : resolve())),
    )
  }, 10_000)
})
