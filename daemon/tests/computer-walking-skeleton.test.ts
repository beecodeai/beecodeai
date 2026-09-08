import { mkdtemp } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { writeComputerConfigAtomic } from '../src/computer/config'
import { Daemon } from '../src/daemon'
import { closeDatabase } from '../src/db/database'

const computerToken = '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  closeDatabase()
  vi.unstubAllEnvs()
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})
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
    let reports = 0
    let statusBody: unknown
    let registeredInstanceId = ''
    let registerCompleted = false
    const fake = createServer((req, res) => {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', async () => {
        expect(req.headers.authorization).toBe(`Computer ${computerToken}`)
        if (req.url === '/api/daemon/computer/heartbeat') {
          const report = JSON.parse(body)
          expect(report).toMatchObject({
            computerId: 859458,
            daemonUrl: `http://127.0.0.1:${daemonPort}`,
            reportSeq: 1,
            sessions: [],
          })
          expect(report.instanceId).toEqual(expect.any(String))
          reports++
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ status: 'acknowledged', reportSeq: report.reportSeq }))
          return
        }
        registers++
        const register = JSON.parse(body)
        expect(register).toMatchObject({
          computerId: 859458,
          daemonUrl: `http://127.0.0.1:${daemonPort}`,
        })
        expect(register.instanceId).toEqual(expect.any(String))
        registeredInstanceId = register.instanceId
        const status = await fetch(`http://127.0.0.1:${daemonPort}/api/daemon/status`)
        statusBody = await status.json()
        res.setHeader('content-type', 'application/json')
        res.end('{"ok":true,"computerId":859458}')
        registerCompleted = true
      })
    })
    servers.push(fake)
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r))
    const address = fake.address()
    if (!address || typeof address === 'string') throw new Error()
    const dir = await mkdtemp(join(tmpdir(), 'computer-walking-'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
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
      computerId: 859458,
      serverUrl: `http://127.0.0.1:${address.port}`,
      computerToken,
    })
    expect(registers).toBe(0)
    await daemon.start()
    await waitFor(() => registerCompleted)
    await waitFor(() => reports === 1)
    expect(statusBody).toMatchObject({
      status: 'ok',
      computerId: 859458,
      instanceId: registeredInstanceId,
    })
    await waitFor(async () => {
      const status = await fetch(`http://127.0.0.1:${daemonPort}/api/daemon/status`)
      const body = (await status.json()) as { computerControl?: { register?: { state?: string } } }
      return body.computerControl?.register?.state === 'registered'
    })
    await daemon.stop()
  })
})
