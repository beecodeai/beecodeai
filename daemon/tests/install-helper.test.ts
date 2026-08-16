import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runInstallHelper, waitForDaemonReady } from '../install-support/install-helper.mjs'

const servers: ReturnType<typeof createServer>[] = []
afterEach(async () =>
  Promise.all(servers.splice(0).map((server) => new Promise<void>((r) => server.close(() => r())))),
)

describe('install helper', () => {
  it('preflights then atomically writes the canonical target-user config', async () => {
    const root = await mkdtemp(join(tmpdir(), 'install-helper-'))
    const path = join(root, 'daemon-config.json')
    const common = [
      '--path',
      path,
      '--computer-id',
      '859458',
      '--server-url',
      'https://server.example.com/',
      '--uid',
      String(process.getuid!()),
      '--gid',
      String(process.getgid!()),
    ]
    await expect(runInstallHelper(['preflight', ...common])).resolves.toBeUndefined()
    await expect(runInstallHelper(['write', ...common])).resolves.toBeUndefined()
    expect(JSON.parse(await readFile(path, 'utf8'))).toEqual({
      computerId: 859458,
      serverUrl: 'https://server.example.com',
    })
    expect((await stat(path)).mode & 0o777).toBe(0o600)
  })

  it('fails preflight for an identity conflict without rewriting it', async () => {
    const root = await mkdtemp(join(tmpdir(), 'install-helper-'))
    const path = join(root, 'daemon-config.json')
    await writeFile(path, '{"computerId":111,"serverUrl":"https://server.example.com"}\n', {
      mode: 0o600,
    })
    await expect(
      runInstallHelper([
        'preflight',
        '--path',
        path,
        '--computer-id',
        '222',
        '--server-url',
        'https://server.example.com',
        '--uid',
        String(process.getuid!()),
        '--gid',
        String(process.getgid!()),
      ]),
    ).rejects.toThrow(/identity conflict/)
    expect(await readFile(path, 'utf8')).toContain('111')
  })

  it('waits for status, exact health identity, and registered state', async () => {
    let statusCalls = 0
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST' && req.url === '/api/daemon/computer/health') {
        res.end('{"ok":true,"computerId":859458}')
        return
      }
      if (req.method === 'GET' && req.url === '/api/daemon/status') {
        statusCalls++
        res.end(
          JSON.stringify({
            computerControl: {
              register: { state: statusCalls >= 2 ? 'registered' : 'registering' },
            },
          }),
        )
        return
      }
      res.statusCode = 404
      res.end('{}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    await expect(
      waitForDaemonReady({
        baseUrl: `http://127.0.0.1:${address.port}`,
        computerId: 859458,
        timeoutMs: 1000,
        intervalMs: 1,
      }),
    ).resolves.toBeUndefined()
    expect(statusCalls).toBeGreaterThanOrEqual(2)
  })

  it('does not accept a mismatched health identity', async () => {
    const server = createServer((req, res) => {
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST') res.end('{"ok":true,"computerId":999999}')
      else res.end('{"computerControl":{"register":{"state":"registered"}}}')
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing address')
    await expect(
      waitForDaemonReady({
        baseUrl: `http://127.0.0.1:${address.port}`,
        computerId: 859458,
        timeoutMs: 30,
        intervalMs: 1,
      }),
    ).rejects.toThrow(/readiness timeout/)
  })
})
