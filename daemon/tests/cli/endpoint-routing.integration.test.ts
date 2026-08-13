import { spawn } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeSessionContext } from '../../src/session-context'

const BIN = resolve(import.meta.dirname, '../../bin/beecodeai')

type RequestRecord = { method: string; path: string; body: unknown }

type StrictEndpoint = {
  url: string
  requests: RequestRecord[]
  close(): Promise<void>
}

const endpoints: StrictEndpoint[] = []
const tempDirs: string[] = []

async function startStrictEndpoint(
  expected: RequestRecord[],
  status = 200,
): Promise<StrictEndpoint> {
  const requests: RequestRecord[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const text = Buffer.concat(chunks).toString('utf8')
    const record = {
      method: request.method ?? '',
      path: request.url ?? '',
      body: text ? JSON.parse(text) : undefined,
    }
    requests.push(record)
    const wanted = expected[requests.length - 1]
    if (!wanted || JSON.stringify(record) !== JSON.stringify(wanted)) {
      response.writeHead(418, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ code: 'UnexpectedRoute', message: JSON.stringify(record) }))
      return
    }
    response.writeHead(status, { 'Content-Type': 'application/json' })
    response.end(
      JSON.stringify(
        status >= 400
          ? {
              code: 'StrictFakeFailure',
              message: 'strict fake rejected request',
              data: { endpoint: 'strict-fake', retryable: false },
            }
          : responseBody(record.path),
      ),
    )
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('strict endpoint did not bind TCP')
  const endpoint: StrictEndpoint = {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolveClose, reject) =>
        server.close((e) => (e ? reject(e) : resolveClose())),
      )
    },
  }
  endpoints.push(endpoint)
  return endpoint
}

async function startStrictAttachmentEndpoint(options: {
  expectedPath: string
  assertBody(body: Buffer, contentType: string): void
  binary?: Buffer
  basePath?: string
}): Promise<StrictEndpoint> {
  const requests: RequestRecord[] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const body = Buffer.concat(chunks)
    requests.push({
      method: request.method ?? '',
      path: request.url ?? '',
      body: body.toString('utf8'),
    })
    try {
      expect(request.method).toBe('POST')
      expect(request.url).toBe(options.expectedPath)
      options.assertBody(body, String(request.headers['content-type'] ?? ''))
    } catch (error) {
      response.writeHead(418, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ code: 'UnexpectedAttachmentRequest', message: String(error) }))
      return
    }
    if (options.binary) {
      response.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(options.binary.length),
        'X-Attachment-Filename': 'strict-fake.bin',
        'X-Attachment-Media-Type': 'application/octet-stream',
      })
      response.end(options.binary)
      return
    }
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ path: '20260813/strict-fake.txt' }))
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('strict endpoint did not bind TCP')
  const endpoint: StrictEndpoint = {
    url: `http://127.0.0.1:${address.port}${options.basePath ?? ''}`,
    requests,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolveClose, reject) =>
        server.close((e) => (e ? reject(e) : resolveClose())),
      )
    },
  }
  endpoints.push(endpoint)
  return endpoint
}

function responseBody(path: string): unknown {
  if (path === '/api/daemon/runtime/models') return { supported: true, loggedIn: true, models: [] }
  if (path === '/api/daemon/runtime/agent-self-test') {
    return {
      agent_id: 'agent-a',
      results: [
        {
          protocol: 'openai',
          model: 'model-a',
          status: 'success',
          latency_ms: 12,
          reply: '收到',
        },
      ],
    }
  }
  if (path === '/api/daemon/heavy/start') return { name: 'build', pid: 4321, status: 'started' }
  if (path === '/api/daemon/heavy/list') return { workloads: [] }
  if (path === '/api/daemon/heavy/stop') return { name: 'build', stopped: true }
  if (path === '/api/daemon/resource') {
    return {
      isolation: 'noop',
      fallback_reason: null,
      guard: {
        psi: { memory: 'ok', io: 'ok' },
        limits: { cpu_cores: 1, memory_high_bytes: 1, memory_max_bytes: 1 },
      },
      disk: { status: 'unavailable', error: 'fake' },
      btrfs: {
        health: { status: 'not_btrfs' },
        subvolumes: { status: 'unavailable', error: 'fake' },
      },
      thermal: { sensors: [] },
      active_session_count: 0,
      sessions: [],
      heavy_workloads: [],
    }
  }
  return {}
}

async function runCli(
  serverUrl: string,
  daemonUrl: string,
  args: string[],
  json = true,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const context = encodeSessionContext({
    serverUrl,
    daemonUrl,
    sessionId: 'session-route-test',
    agentId: 'agent-route-test',
    taskId: 'task-route-test',
  })
  return new Promise((resolveRun, reject) => {
    const cwd = mkdtempSync(join(tmpdir(), 'cli-routing-'))
    const child = spawn(BIN, [...(json ? ['--json'] : []), '--session-context', context, ...args], {
      cwd,
      env: { PATH: process.env.PATH ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000)
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
    child.on('error', reject)
    child.on('close', (status) => {
      clearTimeout(timeout)
      rmSync(cwd, { recursive: true, force: true })
      resolveRun({ status, stdout, stderr })
    })
  })
}

afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()))
  tempDirs.splice(0).forEach((dir) => {
    rmSync(dir, { recursive: true, force: true })
  })
})

describe('CLI fixed endpoint routing from the real entrypoint', () => {
  it.each([
    {
      name: 'center PR metadata',
      args: ['pr', 'view', '--url', 'https://github.com/acme/repo/pull/1'],
      request: {
        method: 'POST',
        path: '/api/pull-request/view',
        body: { url: 'https://github.com/acme/repo/pull/1' },
      },
    },
    {
      name: 'session close desired mutation',
      args: ['session', 'close', '--id', 'session-a'],
      request: { method: 'POST', path: '/api/session/close', body: { id: 'session-a' } },
    },
    {
      name: 'session abandon desired mutation',
      args: ['session', 'abandon', '--id', 'session-a'],
      request: { method: 'POST', path: '/api/session/abandon', body: { id: 'session-a' } },
    },
  ])('$name requests only Server', async ({ args, request }) => {
    const server = await startStrictEndpoint([request])
    const daemon = await startStrictEndpoint([])
    const result = await runCli(server.url, daemon.url, args)
    expect(result).toMatchObject({ status: 0 })
    expect(server.requests).toEqual([request])
    expect(daemon.requests).toEqual([])
  })

  it.each([
    {
      name: 'Runtime models',
      args: ['runtime', 'list-models', '--runtime-type', 'claude'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/models',
        body: { runtime_type: 'claude' },
      },
    },
    {
      name: 'local Provider self-test',
      args: ['model-provider', 'self-test', '--provider-id', 'provider-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/provider-self-test',
        body: { session_id: 'session-route-test', provider_id: 'provider-a' },
      },
    },
    {
      name: 'local Agent self-test',
      args: ['agent', 'self-test', '--agent-id', 'agent-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/agent-self-test',
        body: { session_id: 'session-route-test', agent_id: 'agent-a' },
      },
      humanOutput: true,
      stdout: [
        'Agent agent-a 本机执行材料自检',
        'openai / model-a: ✅ success (12ms)',
        '回复: 收到',
      ],
    },
    {
      name: 'local Session interrupt',
      args: ['session', 'interrupt', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/interrupt',
        body: { session_id: 'session-a' },
      },
    },
    {
      name: 'Daemon resource',
      args: ['daemon', 'resource'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/resource',
        body: { include_btrfs: true },
      },
    },
    {
      name: 'local Session context usage',
      args: ['session', 'context-usage', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/context-usage',
        body: { session_id: 'session-a' },
      },
    },
    {
      name: 'local Session cleanup',
      args: ['session', 'cleanup', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/cleanup',
        body: { session_id: 'session-a' },
      },
    },
    {
      name: 'local heavy start',
      args: ['heavy', 'build', '--', 'node', '-e', 'work()'],
      request: {
        method: 'POST',
        path: '/api/daemon/heavy/start',
        body: { name: 'build', argv: ['node', '-e', 'work()'] },
      },
    },
    {
      name: 'local heavy list',
      args: ['heavy', 'ls'],
      request: { method: 'POST', path: '/api/daemon/heavy/list', body: {} },
    },
    {
      name: 'local heavy stop',
      args: ['heavy', 'stop', 'build'],
      request: { method: 'POST', path: '/api/daemon/heavy/stop', body: { name: 'build' } },
    },
    {
      name: 'local Runtime info',
      args: ['runtime', 'info'],
      request: { method: 'POST', path: '/api/daemon/runtime/runtime-info', body: {} },
    },
    {
      name: 'local Runtime usage',
      args: ['usage', '--days', '14'],
      request: { method: 'POST', path: '/api/daemon/runtime/usage', body: { days: 14 } },
    },
    {
      name: 'local Session git status',
      args: ['session', 'git-status', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/git-status',
        body: { session_id: 'session-a' },
      },
    },
  ])('$name requests only Daemon', async ({ args, request, stdout, humanOutput }) => {
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([request])
    const result = await runCli(server.url, daemon.url, args, !humanOutput)
    expect(result).toMatchObject({ status: 0 })
    if (stdout) {
      for (const line of stdout) expect(result.stdout).toContain(line)
      expect(result.stdout).not.toContain('❌ 自检失败: 未知错误')
    }
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([request])
  })

  it('does not fall back to Daemon when Server rejects a center command', async () => {
    const request = {
      method: 'POST',
      path: '/api/pull-request/view',
      body: { url: 'https://github.com/acme/repo/pull/1' },
    }
    const server = await startStrictEndpoint([request], 500)
    const daemon = await startStrictEndpoint([])
    const result = await runCli(server.url, daemon.url, [
      'pr',
      'view',
      '--url',
      'https://github.com/acme/repo/pull/1',
    ])
    expect(result.status).not.toBe(0)
    expect(JSON.parse(result.stderr.trim())).toEqual({
      code: 'StrictFakeFailure',
      message: 'strict fake rejected request',
      status: 500,
      data: { endpoint: 'strict-fake', retryable: false },
    })
    expect(server.requests).toEqual([request])
    expect(daemon.requests).toEqual([])
  })

  it('does not fall back to Server when Daemon rejects a local command', async () => {
    const request = {
      method: 'POST',
      path: '/api/daemon/session/interrupt',
      body: { session_id: 'session-a' },
    }
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([request], 500)
    const result = await runCli(server.url, daemon.url, [
      'session',
      'interrupt',
      '--id',
      'session-a',
    ])
    expect(result.status).not.toBe(0)
    expect(JSON.parse(result.stderr.trim())).toEqual({
      code: 'StrictFakeFailure',
      message: 'strict fake rejected request',
      status: 500,
      data: { endpoint: 'strict-fake', retryable: false },
    })
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([request])
  })

  it.each([
    {
      name: 'Provider self-test 500',
      args: ['model-provider', 'self-test', '--provider-id', 'provider-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/provider-self-test',
        body: { session_id: 'session-route-test', provider_id: 'provider-a' },
      },
    },
    {
      name: 'Agent self-test 500',
      args: ['agent', 'self-test', '--agent-id', 'agent-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/agent-self-test',
        body: { session_id: 'session-route-test', agent_id: 'agent-a' },
      },
    },
  ])('$name fails without falling back to Server', async ({ args, request }) => {
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([request], 500)
    const result = await runCli(server.url, daemon.url, args)
    expect(result.status).not.toBe(0)
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([request])
  })

  it.each([
    {
      name: 'center command with Server offline',
      owner: 'server' as const,
      args: ['pr', 'view', '--url', 'https://github.com/acme/repo/pull/1'],
    },
    {
      name: 'local command with Daemon offline',
      owner: 'daemon' as const,
      args: ['session', 'interrupt', '--id', 'session-a'],
    },
  ])('$name fails closed without trying the other endpoint', async ({ owner, args }) => {
    const offline = await startStrictEndpoint([])
    const offlineUrl = offline.url
    await offline.close()
    endpoints.splice(endpoints.indexOf(offline), 1)
    const observable = await startStrictEndpoint([])

    const result = await runCli(
      owner === 'server' ? offlineUrl : observable.url,
      owner === 'daemon' ? offlineUrl : observable.url,
      args,
    )

    expect(result.status).not.toBe(0)
    expect(observable.requests).toEqual([])
  })

  it('preserves status for a non-JSON endpoint failure without fallback', async () => {
    const requests: RequestRecord[] = []
    const raw = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      requests.push({
        method: request.method ?? '',
        path: request.url ?? '',
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      response.writeHead(503, { 'Content-Type': 'text/plain' })
      response.end('unavailable')
    })
    await new Promise<void>((resolveListen) => raw.listen(0, '127.0.0.1', resolveListen))
    const address = raw.address()
    if (!address || typeof address === 'string') throw new Error('raw endpoint did not bind TCP')
    const server: StrictEndpoint = {
      url: `http://127.0.0.1:${address.port}`,
      requests,
      close: () => {
        raw.closeAllConnections()
        return new Promise<void>((resolveClose, reject) =>
          raw.close((error) => (error ? reject(error) : resolveClose())),
        )
      },
    }
    endpoints.push(server)
    const daemon = await startStrictEndpoint([])

    const result = await runCli(server.url, daemon.url, [
      'pr',
      'view',
      '--url',
      'https://github.com/acme/repo/pull/1',
    ])

    expect(result.status).not.toBe(0)
    expect(JSON.parse(result.stderr.trim())).toEqual({
      code: 'HttpError',
      message: 'API call failed: 503',
      status: 503,
    })
    expect(daemon.requests).toEqual([])
  })

  it('routes attachment multipart upload only to Server with exact Session context', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-routing-upload-'))
    tempDirs.push(dir)
    const file = join(dir, 'note.txt')
    writeFileSync(file, 'hello strict upload')
    const server = await startStrictAttachmentEndpoint({
      expectedPath: '/control/api/attachment/upload',
      basePath: '/control',
      assertBody(body, contentType) {
        expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
        const text = body.toString('utf8')
        expect(text).toContain('name="session_id"\r\n\r\nsession-route-test')
        expect(text).toContain('name="task_id"\r\n\r\ntask-route-test')
        expect(text).toContain('name="file"; filename="note.txt"')
        expect(text).toContain('\r\n\r\nhello strict upload\r\n')
      },
    })
    const daemon = await startStrictEndpoint([])

    const result = await runCli(server.url, daemon.url, ['attachment', 'upload', '--file', file])

    expect(result.status).toBe(0)
    expect(server.requests).toHaveLength(1)
    expect(daemon.requests).toEqual([])
  })

  it('routes attachment binary download only to Server and atomically creates output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-routing-download-'))
    tempDirs.push(dir)
    const output = join(dir, 'download.bin')
    const bytes = Buffer.from([0, 1, 2, 255])
    const server = await startStrictAttachmentEndpoint({
      expectedPath: '/control/api/attachment/download',
      basePath: '/control',
      binary: bytes,
      assertBody(body, contentType) {
        expect(contentType).toBe('application/json')
        expect(JSON.parse(body.toString('utf8'))).toEqual({
          session_id: 'session-route-test',
          task_id: 'task-route-test',
          attachment_ref: 'attachment://20260813/strict-fake.bin',
        })
      },
    })
    const daemon = await startStrictEndpoint([])

    const result = await runCli(server.url, daemon.url, [
      'attachment',
      'download',
      '--ref',
      'attachment://20260813/strict-fake.bin',
      '--output',
      output,
    ])

    expect(result.status).toBe(0)
    expect(server.requests).toHaveLength(1)
    expect(daemon.requests).toEqual([])
    expect(readFileSync(output)).toEqual(bytes)
    expect(readdirSync(dir)).toEqual(['download.bin'])
  })

  it.each([
    [
      'get',
      ['--id', 'attachment-a'],
      '/control/api/attachment/get',
      { session_id: 'session-route-test', task_id: 'task-route-test', id: 'attachment-a' },
    ],
    [
      'delete',
      ['--id', 'attachment-a'],
      '/control/api/attachment/delete',
      { session_id: 'session-route-test', task_id: 'task-route-test', id: 'attachment-a' },
    ],
  ] as const)('preserves the Server base path for attachment %s', async (command, args, path, body) => {
    const server = await startStrictEndpoint([{ method: 'POST', path, body }])
    server.url += '/control'
    const daemon = await startStrictEndpoint([])

    const result = await runCli(server.url, daemon.url, ['attachment', command, ...args])

    expect(result.status).toBe(0)
    expect(server.requests).toEqual([{ method: 'POST', path, body }])
    expect(daemon.requests).toEqual([])
  })
})
