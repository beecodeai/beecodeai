import { spawn } from 'node:child_process'
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
  if (path === '/api/pull-request/merge') return { outcome: 'merged' }
  if (path === '/api/task/get') {
    return {
      status: 'open',
      privileged_mode: true,
      agent_ids: ['agent-route-test'],
      executor_agent_id: 'agent-route-test',
    }
  }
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
  options: { env?: NodeJS.ProcessEnv; terminateAfterMs?: number } = {},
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
      env: { PATH: process.env.PATH ?? '', ...options.env },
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
      rmSync(cwd, { recursive: true, force: true })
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
        path: '/api/pull-request/view',
        body: { url: 'https://github.com/acme/repo/pull/1' },
      },
    },
    {
      name: 'Agent list',
      args: ['agent', 'list'],
      request: { method: 'POST', path: '/api/agent/list', body: {} },
    },
    {
      name: 'Agent get',
      args: ['agent', 'get', '--id', 'agent-a'],
      request: {
        method: 'POST',
        path: '/api/agent/get',
        body: { id: 'agent-a' },
      },
    },
    {
      name: 'Agent create',
      args: ['agent', 'create', '--id', 'agent-new'],
      request: {
        method: 'POST',
        path: '/api/agent/create',
        body: { id: 'agent-new' },
      },
    },
    {
      name: 'Agent update',
      args: ['agent', 'update', '--id', 'agent-a', '--description', 'updated'],
      request: {
        method: 'POST',
        path: '/api/agent/update',
        body: { id: 'agent-a', description: 'updated' },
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
      args: ['comment', 'list', '--task-id', 'task-a'],
      request: {
        method: 'POST',
        path: '/api/comment/list',
        body: { task_id: 'task-a' },
      },
    },
    {
      name: 'Comment create workflow',
      args: [
        'comment',
        'create',
        '--task-id',
        'task-a',
        '--content',
        'done',
        '--workflow-action',
        'request-review',
      ],
      request: {
        method: 'POST',
        path: '/api/comment/create',
        body: {
          task_id: 'task-a',
          content: 'done',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
          workflow_action: 'request-review',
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
      args: ['credential', 'get', '--id', 'cred-a'],
      request: {
        method: 'POST',
        path: '/api/credential/get',
        body: { id: 'cred-a' },
      },
    },
    {
      name: 'Credential create',
      args: ['credential', 'create', '--id', 'cred-new'],
      request: {
        method: 'POST',
        path: '/api/credential/create',
        body: { id: 'cred-new' },
      },
    },
    {
      name: 'Credential update',
      args: ['credential', 'update', '--id', 'cred-a', '--name', 'renamed'],
      request: {
        method: 'POST',
        path: '/api/credential/update',
        body: { id: 'cred-a', name: 'renamed' },
      },
    },
    {
      name: 'Memory list',
      args: ['memory', 'list'],
      request: {
        method: 'POST',
        path: '/api/memory/list',
        body: { agent_id: 'agent-route-test', include_forgotten: false },
      },
    },
    {
      name: 'Memory add',
      args: ['memory', 'add', '--content', 'fact'],
      request: {
        method: 'POST',
        path: '/api/memory/add',
        body: {
          agent_id: 'agent-route-test',
          author_type: 'agent',
          author_id: 'agent-route-test',
          author_task_id: 'task-route-test',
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
          agent_id: 'agent-route-test',
          author_type: 'agent',
          author_id: 'agent-route-test',
          author_task_id: 'task-route-test',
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
          agent_id: 'agent-route-test',
          author_type: 'agent',
          author_id: 'agent-route-test',
          author_task_id: 'task-route-test',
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
          agent_id: 'agent-route-test',
          author_type: 'agent',
          author_id: 'agent-route-test',
          author_task_id: 'task-route-test',
          ids: [1],
        },
      },
    },
    {
      name: 'Provider list',
      args: ['model-provider', 'list'],
      request: { method: 'POST', path: '/api/model-provider/list', body: {} },
    },
    {
      name: 'Provider get',
      args: ['model-provider', 'get', '--id', 'provider-a'],
      request: {
        method: 'POST',
        path: '/api/model-provider/get',
        body: { id: 'provider-a' },
      },
    },
    {
      name: 'Provider create',
      args: ['model-provider', 'create', '--id', 'provider-new'],
      request: {
        method: 'POST',
        path: '/api/model-provider/create',
        body: { id: 'provider-new' },
      },
    },
    {
      name: 'Provider update',
      args: ['model-provider', 'update', '--id', 'provider-a', '--env', '{}'],
      request: {
        method: 'POST',
        path: '/api/model-provider/update',
        body: { id: 'provider-a', env: {} },
      },
    },
    {
      name: 'PR merge',
      args: ['pr', 'merge', '--url', 'https://github.com/acme/repo/pull/1'],
      request: {
        method: 'POST',
        path: '/api/pull-request/merge',
        body: {
          task_id: 'task-route-test',
          url: 'https://github.com/acme/repo/pull/1',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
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
      args: ['repo', 'get', '--id', 'repo-a'],
      request: {
        method: 'POST',
        path: '/api/repo/get',
        body: { id: 'repo-a' },
      },
    },
    {
      name: 'Repo create',
      args: ['repo', 'create', '--id', 'repo-new'],
      request: {
        method: 'POST',
        path: '/api/repo/create',
        body: { id: 'repo-new', branch: 'main', repo_type: 'git' },
      },
    },
    {
      name: 'Repo update',
      args: ['repo', 'update', '--id', 'repo-a', '--description', 'updated'],
      request: {
        method: 'POST',
        path: '/api/repo/update',
        body: { id: 'repo-a', description: 'updated' },
      },
    },
    {
      name: 'Session list',
      args: ['session', 'list'],
      request: {
        method: 'POST',
        path: '/api/session/list',
        body: { task_id: 'task-route-test' },
      },
    },
    {
      name: 'Session get',
      args: ['session', 'get', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/session/get',
        body: { id: 'session-a' },
      },
    },
    {
      name: 'Task list',
      args: ['task', 'list'],
      request: { method: 'POST', path: '/api/task/list', body: {} },
    },
    {
      name: 'Task get',
      args: ['task', 'get', '--id', 'task-a'],
      request: {
        method: 'POST',
        path: '/api/task/get',
        body: { id: 'task-a' },
      },
    },
    {
      name: 'Task create',
      args: ['task', 'create', '--repo-id', 'repo-a', '--title', 'title'],
      request: {
        method: 'POST',
        path: '/api/task/create',
        body: {
          repo_id: 'repo-a',
          title: 'title',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'Task update',
      args: ['task', 'update', '--id', 'task-a', '--title', 'next'],
      request: {
        method: 'POST',
        path: '/api/task/update',
        body: {
          id: 'task-a',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
          title: 'next',
        },
      },
    },
    {
      name: 'Task close',
      args: ['task', 'close', '--id', 'task-a'],
      request: {
        method: 'POST',
        path: '/api/task/close',
        body: {
          id: 'task-a',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'Task reopen',
      args: ['task', 'reopen', '--id', 'task-a'],
      request: {
        method: 'POST',
        path: '/api/task/reopen',
        body: {
          id: 'task-a',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'Task auto follow-up',
      args: ['task', 'auto-follow-up', '--id', 'task-a', '--disable'],
      request: {
        method: 'POST',
        path: '/api/task/updateAutoFollowUp',
        body: {
          id: 'task-a',
          enabled: false,
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'Task update agents',
      args: ['task', 'update-agents', '--id', 'task-a', '--pause', 'agent-a'],
      request: {
        method: 'POST',
        path: '/api/task/updateAgents',
        body: {
          id: 'task-a',
          changes: [{ action: 'pause_agent', agent_id: 'agent-a' }],
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'Task link',
      args: ['task', 'link', '--id', 'task-a', '--related-id', 'task-b'],
      request: {
        method: 'POST',
        path: '/api/task/link',
        body: {
          id: 'task-a',
          related_task_id: 'task-b',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'Task copy',
      args: ['task', 'copy', '--id', 'task-a', '--target-repo-id', 'repo-b'],
      request: {
        method: 'POST',
        path: '/api/task/copy',
        body: {
          id: 'task-a',
          target_repo_id: 'repo-b',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'Task events',
      args: ['task', 'events', '--id', 'task-a'],
      request: {
        method: 'POST',
        path: '/api/task/getEvents',
        body: { task_id: 'task-a' },
      },
    },
    {
      name: 'Task trigger',
      args: ['task', 'trigger', '--id', 'task-a'],
      request: {
        method: 'POST',
        path: '/api/task/trigger',
        body: {
          id: 'task-a',
          author_id: 'agent-route-test',
          author_type: 'agent',
          author_task_id: 'task-route-test',
        },
      },
    },
    {
      name: 'session close desired mutation',
      args: ['session', 'close', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/session/close',
        body: { id: 'session-a' },
      },
    },
    {
      name: 'session abandon desired mutation',
      args: ['session', 'abandon', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/session/abandon',
        body: { id: 'session-a' },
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
      name: 'local Session messages',
      args: ['session', 'messages', '--id', 'session-a'],
      request: {
        method: 'POST',
        path: '/api/daemon/session/messages',
        body: { session_id: 'session-a' },
      },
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
        path: '/api/daemon/runtime/runtime-info',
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
      'daemon install',
      ['daemon', 'install', '--port', '19628'],
      'sudo:tee /etc/systemd/system/beecodeai-daemon-v6.service',
    ],
    ['daemon uninstall', ['daemon', 'uninstall'], 'sudo:systemctl stop beecodeai-daemon'],
    ['daemon start', ['daemon', 'start'], 'sudo:systemctl start beecodeai-daemon'],
    ['daemon stop', ['daemon', 'stop'], 'sudo:systemctl stop beecodeai-daemon'],
    ['daemon restart', ['daemon', 'restart'], 'sudo:systemctl restart beecodeai-daemon'],
    ['daemon status', ['daemon', 'status'], 'systemctl:is-active beecodeai-daemon'],
    ['daemon logs', ['daemon', 'logs', '--lines', '3'], 'journalctl:-u beecodeai-daemon-v6 -n 3'],
  ] as const)('%s is a successful local service command with zero endpoint requests', async (_name, args, logged) => {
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
  })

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
      [
        'config',
        'set-computer',
        '--computer-id',
        'computer-route-test',
        '--server-url',
        'https://center.test',
        '--listen-port',
        '19628',
      ],
      true,
      { env: { BEECODEAI_DIR: dataDir } },
    )

    expect(result.status).toBe(0)
    expect(JSON.parse(readFileSync(join(dataDir, 'computer.json'), 'utf8'))).toMatchObject({
      computer_id: 'computer-route-test',
      server_url: 'https://center.test',
      listen_port: 19628,
    })
    expect(server.requests).toEqual([])
    expect(daemon.requests).toEqual([])
  })

  it('internal guard reads privilege only from Server and resolves the local real tool', async () => {
    const request = {
      method: 'POST',
      path: '/api/task/get',
      body: { id: 'task-route-test' },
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
      ['internal', 'guard', 'gh', '--', 'pr', 'merge', '1'],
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
        session_id: 'session-route-test',
        task_id: 'task-route-test',
        id: 'attachment-a',
      },
    ],
    [
      'delete',
      ['--id', 'attachment-a'],
      '/control/api/attachment/delete',
      {
        session_id: 'session-route-test',
        task_id: 'task-route-test',
        id: 'attachment-a',
      },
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
