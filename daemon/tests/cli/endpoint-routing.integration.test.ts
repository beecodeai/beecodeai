import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeSessionContext } from '../../src/session-context'

const BIN = resolve(import.meta.dirname, '../../bin/beecodeai')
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

async function runCli(
  serverUrl: string,
  daemonUrl: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv
    terminateAfterMs?: number
    cwd?: string
    json?: boolean
  } = {},
): Promise<{
  status: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}> {
  const ownsCwd = options.cwd === undefined
  const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'cli-smoke-'))
  const child = spawn(BIN, [...(options.json === false ? [] : ['--json']), ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? '',
      BEECODEAI_SESSION_CONTEXT: context(serverUrl, daemonUrl),
      ...options.env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return new Promise((resolveRun, reject) => {
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000)
    const terminate = options.terminateAfterMs
      ? setTimeout(() => child.kill('SIGTERM'), options.terminateAfterMs)
      : undefined
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (status, signal) => {
      clearTimeout(timeout)
      if (terminate) clearTimeout(terminate)
      if (ownsCwd) rmSync(cwd, { recursive: true, force: true })
      resolveRun({ status, signal, stdout, stderr })
    })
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

describe('CLI real entrypoint smoke', () => {
  it('sends one Server command through the installed entrypoint', async () => {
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
      expect(request.headers['x-beecodeai-session-context']).toBe(context(server, daemon))
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ title: 'strict fake' }))
    })
    daemon = await startEndpoint((_request, response) => {
      response.writeHead(418)
      response.end('unexpected daemon request')
    })

    const result = await runCli(server, daemon, ['pr', 'view', '--url', expected.body.url])
    expect(result).toMatchObject({ status: 0, signal: null })
  })

  it('sends one Daemon command through the installed entrypoint', async () => {
    const server = await startEndpoint((_request, response) => {
      response.writeHead(418)
      response.end('unexpected server request')
    })
    const daemon = await startEndpoint((request, response) => {
      expect(request.path).toBe('/api/daemon/session/interrupt')
      expect(JSON.parse(request.body.toString())).toEqual({ sessionId: 627611 })
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end('{}')
    })

    const result = await runCli(server, daemon, ['session', 'interrupt', '--id', '627611'])
    expect(result).toMatchObject({ status: 0, signal: null })
  })

  it('rejects the removed public config command without endpoint requests', async () => {
    const server = await startEndpoint((_request, response) => response.writeHead(418).end())
    const daemon = await startEndpoint((_request, response) => response.writeHead(418).end())
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-smoke-config-'))
    tempDirs.push(dataDir)

    const result = await runCli(server, daemon, ['config', 'get'], {
      env: { BEECODEAI_DIR: dataDir },
    })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain("unknown command 'config'")
    expect(existsSync(join(dataDir, 'daemon-config.json'))).toBe(false)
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
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ id: 'attachment-smoke' }))
    })
    daemon = await startEndpoint((_request, response) => response.writeHead(418).end())

    const result = await runCli(server, daemon, ['attachment', 'upload', '--file', file])
    expect(result).toMatchObject({ status: 0, signal: null })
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

    const download = await runCli(server, daemon, [
      'attachment',
      'download',
      '--ref',
      'attachment://20260813/strict-fake.bin',
      '--output',
      output,
    ])
    expect(download).toMatchObject({ status: 0, signal: null })
    expect(readFileSync(output)).toEqual(bytes)
    expect(readdirSync(dir)).toEqual(['download.bin'])

    const failure = await runCli(server, daemon, [
      'pr',
      'view',
      '--url',
      'https://invalid.test/pr/1',
    ])
    expect(failure.status).not.toBe(0)
    expect(failure.signal).toBeNull()
  })

  it('keeps daemon run alive until termination and root help exits normally', async () => {
    const server = await startEndpoint((_request, response) => response.writeHead(418).end())
    const daemon = await startEndpoint((_request, response) => response.writeHead(418).end())
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-smoke-daemon-'))
    tempDirs.push(dataDir)

    const running = await runCli(server, daemon, ['daemon', 'run', '--port', '0'], {
      env: { BEECODEAI_DIR: dataDir, BEECODEAI_RECURRING_SCHEDULER_ENABLED: '0' },
      terminateAfterMs: 1_000,
    })
    expect(running).toMatchObject({ status: 0, signal: null })
    expect(running.stdout).toContain('Daemon listening on')

    const help = await runCli(server, daemon, [], {
      env: { BEECODEAI_DIR: dataDir },
      json: false,
    })
    expect(help).toMatchObject({ status: 0, signal: null })
    expect(help.stdout).toContain('Usage: beecodeai')
  })
})
