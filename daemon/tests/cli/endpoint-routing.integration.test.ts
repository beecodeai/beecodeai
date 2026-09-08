import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { encodeSessionContext } from '../../src/session-context'

const tempDirs: string[] = []
const servers: Server[] = []

type RequestRecord = {
  method: string
  path: string
  headers: IncomingHttpHeaders
  body: Buffer
}

function context(serverUrl: string, daemonUrl: string): string {
  return encodeSessionContext({
    serverUrl,
    daemonUrl,
    sessionId: 330000,
    agentId: 508284,
    taskId: 513,
    computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
}

async function startEndpoint(
  handler: (request: RequestRecord, response: Response) => void | Promise<void>,
): Promise<string> {
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    try {
      await handler(
        {
          method: request.method ?? '',
          path: request.url ?? '',
          headers: request.headers,
          body: Buffer.concat(chunks),
        },
        response,
      )
    } catch (error) {
      response.writeHead(418, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ code: 'SmokeFixtureFailure', message: String(error) }))
    }
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('fake endpoint did not bind TCP')
  servers.push(server)
  return `http://127.0.0.1:${address.port}`
}

type Response = import('node:http').ServerResponse

async function runEndpointCli(
  serverUrl: string,
  daemonUrl: string,
  args: string[],
  options: {
    env?: Readonly<Record<string, string | undefined>>
    cwd?: string
    json?: boolean
    runDaemon?: (port: string) => Promise<void>
  } = {},
): Promise<{
  exitCode: number
  stdout: string
  stderr: string
}> {
  return runCli({
    argv: [...(options.json === false ? [] : ['--json']), ...args],
    env: {
      BEECODEAI_SESSION_CONTEXT: context(serverUrl, daemonUrl),
      ...options.env,
    },
    cwd: options.cwd,
    runDaemon: options.runDaemon,
    fetch,
  })
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolveClose) => {
          server.closeAllConnections()
          server.close(() => resolveClose())
        }),
    ),
  )
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('CLI endpoint routing', () => {
  it('sends one Server command through runCli', async () => {
    const expected = {
      method: 'POST',
      path: '/api/pullRequest/view',
      body: { taskId: 513, url: 'https://github.com/acme/repo/pull/1' },
    }
    let daemon = ''
    const server = await startEndpoint((request, response) => {
      expect({
        method: request.method,
        path: request.path,
        body: JSON.parse(request.body.toString()),
      }).toEqual(expected)
      expect(request.headers.authorization).toBe(
        'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      )
      expect(request.headers['x-beecodeai-caller-session-id']).toBe('330000')
      expect(request.headers['x-beecodeai-session-context']).toBeUndefined()
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ title: 'strict fake' }))
    })
    daemon = await startEndpoint((_request, response) => {
      response.writeHead(418)
      response.end('unexpected daemon request')
    })

    const result = await runEndpointCli(server, daemon, ['pr', 'view', '--url', expected.body.url])
    expect(result.exitCode).toBe(0)
  })

  it('recognizes a Server business error independently of HTTP status', async () => {
    const server = await startEndpoint((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          code: 'FutureServerBusinessError',
          message: 'safe source detail',
          data: { retry: false },
        }),
      )
    })
    const daemon = await startEndpoint((_request, response) => {
      response.writeHead(418)
      response.end('unexpected daemon request')
    })

    const result = await runEndpointCli(server, daemon, [
      'pr',
      'view',
      '--url',
      'https://github.com/acme/repo/pull/1',
    ])
    expect(result.exitCode).toBe(1)
    expect(JSON.parse(result.stderr)).toMatchObject({
      code: 'FutureServerBusinessError',
      message: 'safe source detail',
      status: 200,
      data: { retry: false },
    })
  })

  it('sends one Daemon command through the installed entrypoint', async () => {
    const server = await startEndpoint((_request, response) => {
      response.writeHead(418)
      response.end('unexpected server request')
    })
    const daemon = await startEndpoint((request, response) => {
      expect(request.path).toBe('/api/daemon/heavy/list')
      expect(JSON.parse(request.body.toString())).toEqual({})
      expect(request.headers.authorization).toBe(
        'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      )
      expect(request.headers['x-beecodeai-caller-session-id']).toBeUndefined()
      expect(request.headers['x-beecodeai-session-context']).toBeUndefined()
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end('{"workloads":[]}')
    })

    const result = await runEndpointCli(server, daemon, ['heavy', 'ls'])
    expect(result.exitCode).toBe(0)
  })

  it('uploads multipart data with the task context through the real entrypoint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-smoke-upload-'))
    tempDirs.push(dir)
    const file = join(dir, 'note.txt')
    writeFileSync(file, 'hello strict upload')
    let daemon = ''
    const server = await startEndpoint((request, response) => {
      expect(request.path).toBe('/api/attachment/upload')
      expect(String(request.body)).toContain('hello strict upload')
      expect(String(request.body)).toContain('name="taskId"\r\n\r\n513')
      expect(request.headers.authorization).toBe(
        'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      )
      expect(request.headers['x-beecodeai-caller-session-id']).toBe('330000')
      expect(request.headers['x-beecodeai-session-context']).toBeUndefined()
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ id: 'attachment-smoke' }))
    })
    daemon = await startEndpoint((_request, response) => response.writeHead(418).end())

    const result = await runEndpointCli(server, daemon, ['attachment', 'upload', '--file', file])
    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual({ id: 'attachment-smoke' })
  })

  it('preserves binary download output and returns non-zero for an endpoint failure', async () => {
    const bytes = Buffer.from([0, 1, 2, 255])
    const dir = mkdtempSync(join(tmpdir(), 'cli-smoke-download-'))
    tempDirs.push(dir)
    const output = join(dir, 'download.bin')
    const server = await startEndpoint((request, response) => {
      if (request.path === '/api/attachment/20260813/strict-fake.bin') {
        response.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(bytes.length),
        })
        response.end(bytes)
        return
      }
      response.writeHead(500, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ code: 'StrictFakeFailure', message: 'rejected' }))
    })
    const daemon = await startEndpoint((_request, response) => response.writeHead(418).end())

    const download = await runEndpointCli(server, daemon, [
      'attachment',
      'download',
      '--ref',
      'mention://attachment/20260813/strict-fake.bin',
      '--output',
      output,
    ])
    expect(download.exitCode).toBe(0)
    expect(readFileSync(output)).toEqual(bytes)
    expect(readdirSync(dir)).toEqual(['download.bin'])

    const failure = await runEndpointCli(server, daemon, [
      'pr',
      'view',
      '--url',
      'https://invalid.test/pr/1',
    ])
    expect(failure.exitCode).not.toBe(0)
  })

  it('delegates daemon run and keeps root help independent of context', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-smoke-daemon-'))
    tempDirs.push(dataDir)

    let port = ''
    const running = await runEndpointCli(
      'http://127.0.0.1:1',
      'http://127.0.0.1:2',
      ['daemon', 'run', '--port', '0'],
      {
        env: { BEECODEAI_DIR: dataDir, BEECODEAI_RECURRING_SCHEDULER_ENABLED: '0' },
        runDaemon: async (value) => {
          port = value
        },
      },
    )
    expect(running.exitCode).toBe(0)
    expect(port).toBe('0')

    const help = await runCli({
      argv: [],
      env: { BEECODEAI_SESSION_CONTEXT: 'invalid+context', BEECODEAI_DIR: dataDir },
      fetch: async () => {
        throw new Error('root help must not fetch')
      },
    })
    expect(help.exitCode).toBe(0)
    expect(help.stdout).toContain('Usage: beecodeai')
    expect(help.requests).toEqual([])
  })
})
