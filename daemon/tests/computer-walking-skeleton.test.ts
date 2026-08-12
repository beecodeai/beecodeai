import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { writeComputerConfigAtomic } from '../src/computer/config'
import { Daemon } from '../src/daemon'

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () =>
  Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r())))),
)
const waitFor = async (fn: () => boolean | Promise<boolean>) => {
  for (let i = 0; i < 200; i++) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 10))
  }
  throw new Error('timeout')
}

describe('Computer register walking skeleton', () => {
  it('registers only after the real listener is ready and permits synchronous health callback', async () => {
    let daemonPort = 0
    let registers = 0
    let healthBody: unknown
    let registerCompleted = false
    const fake = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', async () => {
        registers++
        const register = JSON.parse(body)
        expect(register).toEqual({ computer_id: 'c1', listen_port: daemonPort })
        const health = await fetch(`http://127.0.0.1:${daemonPort}/api/daemon/computer/health`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ computer_id: register.computer_id }),
        })
        healthBody = await health.json()
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true,"computer_id":"c1"}')
        registerCompleted = true
      })
    })
    servers.push(fake)
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
    const address = fake.address()
    if (!address || typeof address === 'string') throw new Error()
    const dir = await mkdtemp(join(tmpdir(), 'computer-walking-'))
    const configPath = join(dir, 'computer.json')
    const daemon = new Daemon({
      port: 0,
      host: '127.0.0.1',
      computerConfigPath: configPath,
      onListenerReady: (port) => {
        daemonPort = port
      },
    })
    await writeComputerConfigAtomic(configPath, {
      computer_id: 'c1',
      server_url: `http://127.0.0.1:${address.port}`,
      listen_port: 1,
    })
    await daemon.start()
    expect(registers).toBe(0)
    await writeComputerConfigAtomic(configPath, {
      computer_id: 'c1',
      server_url: `http://127.0.0.1:${address.port}`,
      listen_port: daemonPort,
    })
    await waitFor(() => registerCompleted)
    expect(healthBody).toEqual({ ok: true, computer_id: 'c1' })
    await waitFor(async () => {
      const status = await fetch(`http://127.0.0.1:${daemonPort}/api/status`)
      const body = (await status.json()) as { computer_control?: { register?: { state?: string } } }
      return body.computer_control?.register?.state === 'registered'
    })
    await daemon.stop()
  })
})
