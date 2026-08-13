import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const dirs: string[] = []
const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((r) => server.close(() => r()))),
  )
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.resetModules()
})

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition timed out')
}

describe('production Daemon Session composition', () => {
  it('registers canonical routes and retains a strict context failure until a fresh status ACK', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'daemon-session-composition-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))

    let daemonPort = 0
    const observed: string[] = []
    const fakeServer = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => (raw += chunk))
      request.on('end', async () => {
        response.setHeader('content-type', 'application/json')
        if (request.url === '/api/daemon/computer/register') {
          response.end('{"ok":true,"computerId":"c1"}')
          return
        }
        if (request.url === '/api/daemon/executionContext/get') {
          // Unknown fields are rejected by the strict client without echoing the canary.
          response.end('{"secret":"CONTEXT_CANARY"}')
          return
        }
        if (request.url === '/api/daemon/session/statusChanged') {
          const { sessionId } = JSON.parse(raw) as { sessionId: string }
          const status = await fetch(`http://127.0.0.1:${daemonPort}/api/daemon/session/status`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ session_ids: [sessionId] }),
          })
          const body = (await status.json()) as {
            sessions: Array<{ lastStatus: string; runtimePresent: boolean }>
          }
          observed.push(body.sessions[0].lastStatus)
          response.end(
            JSON.stringify({
              status: 'acknowledged',
              sessionId,
              observed_status: body.sessions[0].lastStatus,
            }),
          )
          return
        }
        response.statusCode = 404
        response.end('{"error":{"code":"NOT_FOUND","message":"not found"}}')
      })
    })
    servers.push(fakeServer)
    await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', resolve))
    const address = fakeServer.address()
    if (!address || typeof address === 'string') throw new Error('missing fake Server address')

    const configPath = join(dir, 'computer.json')
    const { writeComputerConfigAtomic } = await import('../../src/computer/config')
    await writeComputerConfigAtomic(configPath, {
      computerId: 'c1',
      server_url: `http://127.0.0.1:${address.port}`,
      listenPort: 1,
    })
    const { Daemon } = await import('../../src/daemon')
    const daemon = new Daemon({
      host: '127.0.0.1',
      port: 0,
      computerConfigPath: configPath,
      onListenerReady: (port) => (daemonPort = port),
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    await daemon.start()
    try {
      const ensure = await fetch(`http://127.0.0.1:${daemonPort}/api/daemon/session/ensure`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: 's1', taskId: 't1', agentId: 'a1' }),
      })
      expect(ensure.status).toBe(200)
      expect(await ensure.json()).toEqual({ status: 'accepted', lastStatus: 'preparing' })

      await waitFor(() => observed.includes('failed'))
      await waitFor(async () => {
        const status = await fetch(`http://127.0.0.1:${daemonPort}/api/daemon/session/status`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_ids: ['s1'] }),
        })
        return (
          ((await status.json()) as { sessions: Array<{ lastStatus: string }> }).sessions[0]
            .lastStatus === 'not_running'
        )
      })
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('CONTEXT_CANARY')
    } finally {
      errorSpy.mockRestore()
      await daemon.stop()
    }
  })
})
