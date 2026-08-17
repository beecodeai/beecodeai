import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeSessionContext } from '../../src/session-context'

const BIN = resolve(import.meta.dirname, '../../bin/beecodeai')

type RequestRecord = { method: string; path: string; body: unknown }

const STRICT_ATTACHMENT = {
  id: 'attachment-route-test',
  attachmentRef: 'attachment://20260815/strict-fake.txt',
  filename: 'note.txt',
  mediaType: 'text/plain',
  sizeBytes: 19,
}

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
    if (!wanted || !isDeepStrictEqual(record, wanted)) {
      response.writeHead(418, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          code: 'UnexpectedRoute',
          message: JSON.stringify(record),
        }),
      )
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
  assertBody(body: Buffer, contentType: string, sessionContext: string): void
  binary?: Buffer
  basePath?: string
  expectedMethod?: 'GET' | 'POST'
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
      expect(request.method).toBe(options.expectedMethod ?? 'POST')
      expect(request.url).toBe(options.expectedPath)
      options.assertBody(
        body,
        String(request.headers['content-type'] ?? ''),
        String(request.headers['x-beecodeai-session-context'] ?? ''),
      )
    } catch (error) {
      response.writeHead(418, { 'Content-Type': 'application/json' })
      response.end(
        JSON.stringify({
          code: 'UnexpectedAttachmentRequest',
          message: String(error),
        }),
      )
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
    response.end(JSON.stringify(STRICT_ATTACHMENT))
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
  if (path === '/api/daemon/runtime/models') return { supported: true, loggedIn: true, items: [] }
  if (path === '/api/pullRequest/merge') return { outcome: 'merged' }
  if (path === '/api/task/getEvents') return { items: [] }
  if (path === '/api/memory/list') {
    return {
      effectiveContexts: { agent: { capacityChars: 8000, usedChars: 0 } },
      items: [],
    }
  }
  if (path.startsWith('/api/memory/')) return { affectedMemoryIds: [] }
  if (path === '/api/task/get') {
    return {
      status: 'open',
      privilegedMode: true,
      agentIds: [508284],
      executorAgentId: 508284,
    }
  }
  if (path === '/api/daemon/heavy/start') return { name: 'build', pid: 4321, status: 'started' }
  if (path === '/api/daemon/heavy/list') return { workloads: [] }
  if (path === '/api/daemon/heavy/stop') return { name: 'build', stopped: true }
  if (path === '/api/daemon/resource') {
    return {
      isolation: 'noop',
      fallbackReason: null,
      guard: {
        psi: { memory: 'ok', io: 'ok' },
        limits: { cpuCores: 1, memoryHighBytes: 1, memoryMaxBytes: 1 },
      },
      disk: { status: 'unavailable', error: 'fake' },
      btrfs: {
        health: { status: 'not_btrfs' },
        subvolumes: { status: 'unavailable', error: 'fake' },
      },
      thermal: { sensors: [] },
      activeSessionCount: 0,
      sessions: [],
      heavyWorkloads: [],
    }
  }
  return {}
}

async function runCli(
  serverUrl: string,
  daemonUrl: string,
  args: string[],
  json = true,
  options: { env?: NodeJS.ProcessEnv; terminateAfterMs?: number; cwd?: string } = {},
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const context = encodeSessionContext({
    serverUrl,
    daemonUrl,
    sessionId: 330000,
    agentId: 508284,
    taskId: 513,
  })
  return new Promise((resolveRun, reject) => {
    const ownsCwd = options.cwd === undefined
    const cwd = options.cwd ?? mkdtempSync(join(tmpdir(), 'cli-routing-'))
    const child = spawn(BIN, [...(json ? ['--json'] : []), ...args], {
      cwd,
      env: {
        PATH: process.env.PATH ?? '',
        BEECODEAI_SESSION_CONTEXT: context,
        ...options.env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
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
      resolveRun({ status: status ?? (signal === 'SIGTERM' ? 0 : null), stdout, stderr })
    })
  })
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`)
  chmodSync(path, 0o755)
}

function createServiceCommandPath(): { dir: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), 'cli-routing-service-bin-'))
  tempDirs.push(dir)
  const log = join(dir, 'calls.log')
  writeExecutable(
    join(dir, 'sudo'),
    `printf 'sudo:%s\\n' "$*" >> ${JSON.stringify(log)}\ncat >/dev/null || true`,
  )
  writeExecutable(
    join(dir, 'systemctl'),
    `printf 'systemctl:%s\\n' "$*" >> ${JSON.stringify(log)}\nif [ "$1" = is-active ]; then printf 'inactive\\n'; fi`,
  )
  writeExecutable(
    join(dir, 'journalctl'),
    `printf 'journalctl:%s\\n' "$*" >> ${JSON.stringify(log)}`,
  )
  return { dir, log }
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
        path: '/api/pullRequest/view',
        body: { taskId: 513, url: 'https://github.com/acme/repo/pull/1' },
      },
    },
    {
      name: 'Agent list',
      args: ['agent', 'list'],
      request: { method: 'POST', path: '/api/agent/list', body: {} },
    },
    {
      name: 'Agent get',
      args: ['agent', 'get', '--id', '529838'],
      request: {
        method: 'POST',
        path: '/api/agent/get',
        body: { id: 529838 },
      },
    },
    {
      name: 'Agent create',
      args: [
        'agent',
        'create',
        '--name',
        'Agent New',
        '--computer-id',
        '59843',
        '--runtime-type',
        'codebuddy',
      ],
      request: {
        method: 'POST',
        path: '/api/agent/create',
        body: { name: 'Agent New', computerId: 59843, runtimeType: 'codebuddy' },
      },
    },
    {
      name: 'Agent update',
      args: ['agent', 'update', '--id', '529838', '--description', 'updated'],
      request: {
        method: 'POST',
        path: '/api/agent/update',
        body: { id: 529838, description: 'updated' },
      },
    },
    {
      name: 'Collection list',
      args: ['collection', 'list'],
      request: { method: 'POST', path: '/api/collection/list', body: {} },
    },
    {
      name: 'Collection get',
      args: ['collection', 'get', '--id', '7'],
      request: { method: 'POST', path: '/api/collection/get', body: { id: 7 } },
    },
    {
      name: 'Collection create',
      args: ['collection', 'create', '--name', 'group'],
      request: {
        method: 'POST',
        path: '/api/collection/create',
        body: { name: 'group' },
      },
    },
    {
      name: 'Collection update',
      args: ['collection', 'update', '--id', '7', '--name', 'next'],
      request: {
        method: 'POST',
        path: '/api/collection/update',
        body: { id: 7, name: 'next' },
      },
    },
    {
      name: 'Comment list',
      args: ['comment', 'list', '--task-id', '101', '--after-id', '7'],
      request: {
        method: 'POST',
        path: '/api/comment/list',
        body: { taskId: 101, afterEventId: 7 },
      },
    },
    {
      name: 'Comment create workflow',
      args: [
        'comment',
        'create',
        '--task-id',
        '101',
        '--content',
        'done',
        '--workflow-action',
        'request-review',
      ],
      request: {
        method: 'POST',
        path: '/api/comment/create',
        body: {
          taskId: 101,
          content: 'done',
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
          workflowAction: 'request-review',
        },
      },
    },
    {
      name: 'Credential list',
      args: ['credential', 'list'],
      request: { method: 'POST', path: '/api/credential/list', body: {} },
    },
    {
      name: 'Credential get',
      args: ['credential', 'get', '--id', '771001'],
      request: {
        method: 'POST',
        path: '/api/credential/get',
        body: { id: 771001 },
      },
    },
    {
      name: 'Credential create',
      args: ['credential', 'create', '--name', 'Credential New'],
      request: {
        method: 'POST',
        path: '/api/credential/create',
        body: { name: 'Credential New' },
      },
    },
    {
      name: 'Credential update',
      args: ['credential', 'update', '--id', '771001', '--name', 'renamed'],
      request: {
        method: 'POST',
        path: '/api/credential/update',
        body: { id: 771001, name: 'renamed' },
      },
    },
    {
      name: 'Memory list',
      args: ['memory', 'list'],
      request: {
        method: 'POST',
        path: '/api/memory/list',
        body: { authorType: 'agent', authorId: 508284, authorTaskId: 513 },
      },
    },
    {
      name: 'Memory add',
      args: ['memory', 'add', '--content', 'fact'],
      request: {
        method: 'POST',
        path: '/api/memory/add',
        body: {
          authorType: 'agent',
          authorId: 508284,
          authorTaskId: 513,
          contents: ['fact'],
        },
      },
    },
    {
      name: 'Memory reinforce',
      args: ['memory', 'reinforce', '--id', '1'],
      request: {
        method: 'POST',
        path: '/api/memory/reinforce',
        body: {
          authorType: 'agent',
          authorId: 508284,
          authorTaskId: 513,
          ids: [1],
        },
      },
    },
    {
      name: 'Memory edit',
      args: ['memory', 'edit', '--id', '1', '--content', 'updated'],
      request: {
        method: 'POST',
        path: '/api/memory/edit',
        body: {
          authorType: 'agent',
          authorId: 508284,
          authorTaskId: 513,
          id: 1,
          content: 'updated',
        },
      },
    },
    {
      name: 'Memory forget',
      args: ['memory', 'forget', '--id', '1'],
      request: {
        method: 'POST',
        path: '/api/memory/forget',
        body: {
          authorType: 'agent',
          authorId: 508284,
          authorTaskId: 513,
          ids: [1],
        },
      },
    },
    {
      name: 'Provider list',
      args: ['model-provider', 'list'],
      request: { method: 'POST', path: '/api/modelProvider/list', body: {} },
    },
    {
      name: 'Provider get',
      args: ['model-provider', 'get', '--id', '772001'],
      request: {
        method: 'POST',
        path: '/api/modelProvider/get',
        body: { id: 772001 },
      },
    },
    {
      name: 'Provider create',
      args: ['model-provider', 'create', '--name', 'Provider New'],
      request: {
        method: 'POST',
        path: '/api/modelProvider/create',
        body: { name: 'Provider New' },
      },
    },
    {
      name: 'Provider update',
      args: ['model-provider', 'update', '--id', '772001', '--env', '{}'],
      request: {
        method: 'POST',
        path: '/api/modelProvider/update',
        body: { id: 772001, env: {} },
      },
    },
    {
      name: 'PR merge',
      args: ['pr', 'merge', '--url', 'https://github.com/acme/repo/pull/1'],
      request: {
        method: 'POST',
        path: '/api/pullRequest/merge',
        body: {
          taskId: 513,
          url: 'https://github.com/acme/repo/pull/1',
        },
      },
    },
    {
      name: 'Repo list',
      args: ['repo', 'list'],
      request: { method: 'POST', path: '/api/repo/list', body: {} },
    },
    {
      name: 'Repo get',
      args: ['repo', 'get', '--id', '178997'],
      request: {
        method: 'POST',
        path: '/api/repo/get',
        body: { id: 178997 },
      },
    },
    {
      name: 'Repo create',
      args: ['repo', 'create', '--name', 'Repo New'],
      request: {
        method: 'POST',
        path: '/api/repo/create',
        body: { name: 'Repo New', branch: 'main', repoType: 'git' },
      },
    },
    {
      name: 'Repo update',
      args: ['repo', 'update', '--id', '178997', '--description', 'updated'],
      request: {
        method: 'POST',
        path: '/api/repo/update',
        body: { id: 178997, description: 'updated' },
      },
    },
    {
      name: 'Session list',
      args: ['session', 'list', '--status', 'turn-running'],
      request: {
        method: 'POST',
        path: '/api/session/list',
        body: { taskId: 513, lastStatus: 'turn_running' },
      },
    },
    {
      name: 'Session get',
      args: ['session', 'get', '--id', '627611'],
      request: {
        method: 'POST',
        path: '/api/session/get',
        body: { sessionId: 627611 },
      },
    },
    {
      name: 'Task list',
      args: ['task', 'list'],
      request: { method: 'POST', path: '/api/task/list', body: {} },
    },
    {
      name: 'Task get',
      args: ['task', 'get', '--id', '101'],
      request: {
        method: 'POST',
        path: '/api/task/get',
        body: { id: 101 },
      },
    },
    {
      name: 'Task create',
      args: ['task', 'create', '--repo-id', '178997', '--title', 'title'],
      request: {
        method: 'POST',
        path: '/api/task/create',
        body: {
          repoId: 178997,
          title: 'title',
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
        },
      },
    },
    {
      name: 'Task update',
      args: ['task', 'update', '--id', '101', '--title', 'next'],
      request: {
        method: 'POST',
        path: '/api/task/update',
        body: {
          id: 101,
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
          title: 'next',
        },
      },
    },
    {
      name: 'Task close',
      args: ['task', 'close', '--id', '101'],
      request: {
        method: 'POST',
        path: '/api/task/close',
        body: {
          id: 101,
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
        },
      },
    },
    {
      name: 'Task reopen',
      args: ['task', 'reopen', '--id', '101'],
      request: {
        method: 'POST',
        path: '/api/task/reopen',
        body: {
          id: 101,
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
        },
      },
    },
    {
      name: 'Task auto follow-up',
      args: ['task', 'auto-follow-up', '--id', '101', '--disable'],
      request: {
        method: 'POST',
        path: '/api/task/setAutoFollowUp',
        body: {
          id: 101,
          enabled: false,
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
        },
      },
    },
    {
      name: 'Task update agents',
      args: ['task', 'update-agents', '--id', '101', '--pause', '529838'],
      request: {
        method: 'POST',
        path: '/api/task/updateAgents',
        body: {
          id: 101,
          changes: [{ action: 'pause_agent', agentId: 529838 }],
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
        },
      },
    },
    {
      name: 'Task link',
      args: ['task', 'link', '--id', '101', '--related-id', '102'],
      request: {
        method: 'POST',
        path: '/api/task/link',
        body: {
          id: 101,
          relatedId: 102,
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
        },
      },
    },
    {
      name: 'Task change repo without reset confirmation',
      args: ['task', 'change-repo', '--id', '101', '--target-repo-id', '93199'],
      request: {
        method: 'POST',
        path: '/api/task/changeRepo',
        body: {
          id: 101,
          repoId: 93199,
        },
      },
    },
    {
      name: 'Task change repo with reset confirmation',
      args: ['task', 'change-repo', '--id', '101', '--target-repo-id', '93199', '--confirm-reset'],
      request: {
        method: 'POST',
        path: '/api/task/changeRepo',
        body: {
          id: 101,
          repoId: 93199,
          confirmReset: true,
        },
      },
    },
    {
      name: 'Task events',
      args: ['task', 'events', '--id', '101', '--after-id', '7'],
      request: {
        method: 'POST',
        path: '/api/task/getEvents',
        body: { taskId: 101, afterEventId: 7 },
      },
    },
    {
      name: 'Task trigger',
      args: ['task', 'trigger', '--id', '101'],
      request: {
        method: 'POST',
        path: '/api/task/trigger',
        body: {
          id: 101,
          authorId: 508284,
          authorType: 'agent',
          authorTaskId: 513,
        },
      },
    },
    {
      name: 'session close desired mutation',
      args: ['session', 'close', '--id', '627611'],
      request: {
        method: 'POST',
        path: '/api/session/close',
        body: { sessionId: 627611 },
      },
    },
    {
      name: 'session abandon desired mutation',
      args: ['session', 'abandon', '--id', '627611'],
      request: {
        method: 'POST',
        path: '/api/session/abandon',
        body: { sessionId: 627611 },
      },
    },
  ])('$name requests only Server', async ({ args, request }) => {
    const server = await startStrictEndpoint([request])
    const daemon = await startStrictEndpoint([])
    const result = await runCli(server.url, daemon.url, args)
    expect(result).toMatchObject({ status: 0 })
    expect(server.requests).toEqual([request])
    expect(daemon.requests).toEqual([])
  })

  it('documents and rejects missing Agent Computer/Runtime before transport', async () => {
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([])
    const help = await runCli(server.url, daemon.url, ['agent', 'create', '--help'], false)
    expect(help.status).toBe(0)
    expect(help.stdout).toContain('--computer-id <id>')
    expect(help.stdout).toContain('--runtime-type <type>')

    const missingComputer = await runCli(server.url, daemon.url, [
      'agent',
      'create',
      '--name',
      'Missing Computer',
      '--runtime-type',
      'codebuddy',
    ])
    expect(missingComputer.status).toBe(1)
    expect(missingComputer.stderr).toContain("required option '--computer-id <id>' not specified")

    const missingRuntime = await runCli(server.url, daemon.url, [
      'agent',
      'create',
      '--name',
      'Missing Runtime',
      '--computer-id',
      '59843',
    ])
    expect(missingRuntime.status).toBe(1)
    expect(missingRuntime.stderr).toContain("required option '--runtime-type <type>' not specified")
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([])
  })

  it.each([
    {
      name: 'Runtime models',
      args: ['runtime', 'list-models', '--runtime-type', 'claude'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/models',
        body: { runtimeType: 'claude' },
      },
    },
    {
      name: 'local Session messages',
      args: ['session', 'messages', '--id', '627611'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/messages',
        body: { sessionId: 627611 },
      },
    },
    {
      name: 'local Session interrupt',
      args: ['session', 'interrupt', '--id', '627611'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/interrupt',
        body: { sessionId: 627611 },
      },
    },
    {
      name: 'Daemon resource',
      args: ['daemon', 'resource'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/resource',
        body: {},
      },
    },
    {
      name: 'local Session context usage',
      args: ['session', 'context-usage', '--id', '627611'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/contextUsage',
        body: { sessionId: 627611 },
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
      request: {
        method: 'POST',
        path: '/api/daemon/heavy/stop',
        body: { name: 'build' },
      },
    },
    {
      name: 'local Runtime info',
      args: ['runtime', 'info'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/runtimeInfo',
        body: {},
      },
    },
    {
      name: 'local Runtime usage',
      args: ['usage', '--days', '14'],
      request: {
        method: 'POST',
        path: '/api/daemon/runtime/usage',
        body: { days: 14 },
      },
    },
    {
      name: 'local Session git status',
      args: ['session', 'git-status', '--id', '627611'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/gitStatus',
        body: { sessionId: 627611 },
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

  it('sends Heavy cwd, environment, and argv without reinterpreting values', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'cli-routing-heavy-'))
    tempDirs.push(cwd)
    const server = await startStrictEndpoint([])
    const expected: RequestRecord[] = []
    const daemon = await startStrictEndpoint(expected)
    const path = process.env.PATH ?? ''
    const context = encodeSessionContext({
      serverUrl: server.url,
      daemonUrl: daemon.url,
      sessionId: 330000,
      agentId: 508284,
      taskId: 513,
    })
    const request = {
      method: 'POST',
      path: '/api/daemon/heavy/start',
      body: {
        name: 'build',
        argv: ['probe', '', 'Unicode-中文', 'quote"single', 'back\\slash'],
        cwd,
        env: {
          PATH: path,
          PWD: cwd,
          SHLVL: '0',
          BEECODEAI_SESSION_CONTEXT: context,
          CUSTOM_VALUE: 'literal value',
          EMPTY_VALUE: '',
        },
      },
    }
    expected.push(request)

    const result = await runCli(
      server.url,
      daemon.url,
      ['heavy', 'build', '--', 'probe', '', 'Unicode-中文', 'quote"single', 'back\\slash'],
      true,
      { cwd, env: { CUSTOM_VALUE: 'literal value', EMPTY_VALUE: '' } },
    )

    expect(result.status, result.stderr).toBe(0)
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([request])
  })

  it('does not fall back to Daemon when Server rejects a center command', async () => {
    const request = {
      method: 'POST',
      path: '/api/pullRequest/view',
      body: { taskId: 513, url: 'https://github.com/acme/repo/pull/1' },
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
      body: { sessionId: 627611 },
    }
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([request], 500)
    const result = await runCli(server.url, daemon.url, ['session', 'interrupt', '--id', '627611'])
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

  it.each([])('$name fails without falling back to Server', async ({ args, request }) => {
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
      args: ['session', 'interrupt', '--id', '627611'],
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
        expect(text).not.toContain('name="sessionId"')
        expect(text).toContain('name="taskId"\r\n\r\n513')
        expect(text).toContain('name="file"; filename="note.txt"')
        expect(text).toContain('\r\n\r\nhello strict upload\r\n')
      },
    })
    const daemon = await startStrictEndpoint([])

    const result = await runCli(server.url, daemon.url, ['attachment', 'upload', '--file', file])

    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(STRICT_ATTACHMENT)
    expect(server.requests).toHaveLength(1)
    expect(daemon.requests).toEqual([])
  })

  it('routes attachment binary download only to Server and atomically creates output', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cli-routing-download-'))
    tempDirs.push(dir)
    const output = join(dir, 'download.bin')
    const bytes = Buffer.from([0, 1, 2, 255])
    const server = await startStrictAttachmentEndpoint({
      expectedPath: '/control/api/attachment/20260813/strict-fake.bin',
      expectedMethod: 'GET',
      basePath: '/control',
      binary: bytes,
      assertBody(body, contentType, sessionContext) {
        expect(body).toHaveLength(0)
        expect(contentType).toBe('')
        expect(sessionContext).toBe('')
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
    ['daemon uninstall', ['daemon', 'uninstall'], 'sudo:systemctl stop beecodeai-daemon'],
    ['daemon start', ['daemon', 'start'], 'sudo:systemctl start beecodeai-daemon'],
    ['daemon stop', ['daemon', 'stop'], 'sudo:systemctl stop beecodeai-daemon'],
    ['daemon restart', ['daemon', 'restart'], 'sudo:systemctl restart beecodeai-daemon'],
    ['daemon status', ['daemon', 'status'], 'systemctl:is-active beecodeai-daemon'],
    ['daemon logs', ['daemon', 'logs', '--lines', '3'], 'journalctl:-u beecodeai-daemon-v6 -n 3'],
  ] as const)(
    '%s is a successful local service command with zero endpoint requests',
    async (_name, args, logged) => {
      const server = await startStrictEndpoint([])
      const daemon = await startStrictEndpoint([])
      const commands = createServiceCommandPath()

      const result = await runCli(server.url, daemon.url, [...args], true, {
        env: { PATH: `${commands.dir}:${process.env.PATH ?? ''}` },
      })

      expect(result.status).toBe(0)
      expect(readFileSync(commands.log, 'utf8')).toContain(logged)
      expect(server.requests).toEqual([])
      expect(daemon.requests).toEqual([])
    },
  )

  it('config get is a successful local command with zero endpoint requests', async () => {
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([])
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-routing-config-'))
    tempDirs.push(dataDir)

    const result = await runCli(server.url, daemon.url, ['config', 'get'], true, {
      env: { BEECODEAI_DIR: dataDir },
    })

    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toMatchObject({ dataDir })
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([])
  })

  it('config set-computer writes only the isolated local config with zero endpoint requests', async () => {
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([])
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-routing-computer-config-'))
    tempDirs.push(dataDir)

    const result = await runCli(
      server.url,
      daemon.url,
      ['config', 'set-computer', '--computer-id', '52633', '--server-url', 'https://center.test'],
      true,
      { env: { BEECODEAI_DIR: dataDir } },
    )

    expect(result.status).toBe(0)
    expect(JSON.parse(readFileSync(join(dataDir, 'daemon-config.json'), 'utf8'))).toMatchObject({
      computerId: 52633,
      serverUrl: 'https://center.test',
    })
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([])
  })

  it('internal guard reads privilege only from Server and resolves the local real tool', async () => {
    const request = {
      method: 'POST',
      path: '/api/task/get',
      body: { id: 513 },
    }
    const server = await startStrictEndpoint([request])
    const daemon = await startStrictEndpoint([])
    const dir = mkdtempSync(join(tmpdir(), 'cli-routing-real-tool-'))
    tempDirs.push(dir)
    const realGh = join(dir, 'gh')
    writeExecutable(realGh, 'exit 0')

    const result = await runCli(
      server.url,
      daemon.url,
      ['__internal', 'guard', 'gh', '--', 'pr', 'merge', '1'],
      false,
      { env: { PATH: `${dir}:${process.env.PATH ?? ''}` } },
    )

    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe(realGh)
    expect(server.requests).toEqual([request])
    expect(daemon.requests).toEqual([])
  })

  it.each([
    ['daemon run', ['daemon', 'run', '--port', '0']],
    ['default daemon action', []],
  ] as const)('%s starts locally without trying either Session endpoint', async (_name, args) => {
    const server = await startStrictEndpoint([])
    const daemon = await startStrictEndpoint([])
    const dataDir = mkdtempSync(join(tmpdir(), 'cli-routing-daemon-run-'))
    tempDirs.push(dataDir)

    const result = await runCli(server.url, daemon.url, [...args], false, {
      env: {
        BEECODEAI_DIR: dataDir,
        BEECODEAI_RECURRING_SCHEDULER_ENABLED: '0',
      },
      terminateAfterMs: 1_000,
    })

    expect(result.status).toBe(0)
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([])
  })

  it.each([
    [
      'get',
      ['--id', 'attachment-a'],
      '/control/api/attachment/get',
      {
        sessionId: 330000,
        taskId: 513,
        id: 'attachment-a',
      },
    ],
    [
      'delete',
      ['--id', 'attachment-a'],
      '/control/api/attachment/delete',
      {
        sessionId: 330000,
        taskId: 513,
        id: 'attachment-a',
      },
    ],
  ] as const)(
    'preserves the Server base path for attachment %s',
    async (command, args, path, body) => {
      const server = await startStrictEndpoint([{ method: 'POST', path, body }])
      server.url += '/control'
      const daemon = await startStrictEndpoint([])

      const result = await runCli(server.url, daemon.url, ['attachment', command, ...args])

      expect(result.status).toBe(0)
      expect(server.requests).toEqual([{ method: 'POST', path, body }])
      expect(daemon.requests).toEqual([])
    },
  )
})
