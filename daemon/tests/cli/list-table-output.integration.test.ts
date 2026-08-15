import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { encodeSessionContext } from '../../src/session-context'

const BIN = resolve(import.meta.dirname, '../../bin/beecodeai')
const TASK_ID = 'task-list-output-context'

type ListCase = {
  name: string
  args: string[]
  path: string
  body: Record<string, unknown>
  headers: string[]
}

type Endpoint = {
  url: string
  requests: Array<{ method: string; path: string; body: unknown }>
  close(): Promise<void>
}

const endpoints: Endpoint[] = []

const LIST_CASES: ListCase[] = [
  {
    name: 'agent list',
    args: ['agent', 'list'],
    path: '/api/agent/list',
    body: {},
    headers: ['ID', 'NAME', 'PROVIDER', 'UPDATED'],
  },
  {
    name: 'collection list',
    args: ['collection', 'list'],
    path: '/api/collection/list',
    body: {},
    headers: ['ID', 'NAME', 'REPOS', 'UPDATED'],
  },
  {
    name: 'comment list',
    args: ['comment', 'list', '--task-id', 'task-target'],
    path: '/api/comment/list',
    body: { taskId: 'task-target' },
    headers: ['ID', 'AUTHOR', 'CONTENT', 'CREATED'],
  },
  {
    name: 'credential list',
    args: ['credential', 'list'],
    path: '/api/credential/list',
    body: {},
    headers: ['ID', 'NAME', 'DESCRIPTION', 'FILES', 'UPDATED'],
  },
  {
    name: 'model-provider list',
    args: ['model-provider', 'list'],
    path: '/api/modelProvider/list',
    body: {},
    headers: ['ID', 'UPDATED'],
  },
  {
    name: 'repo list',
    args: ['repo', 'list'],
    path: '/api/repo/list',
    body: {},
    headers: ['ID', 'TYPE', 'GIT_URL', 'LOCAL_PATH', 'BRANCH', 'SUBDIR', 'DESCRIPTION', 'UPDATED'],
  },
  {
    name: 'session list',
    args: ['session', 'list'],
    path: '/api/session/list',
    body: { taskId: TASK_ID },
    headers: ['ID', 'AGENT', 'STATUS', 'ENDED', 'REASON'],
  },
  {
    name: 'task list',
    args: ['task', 'list'],
    path: '/api/task/list',
    body: {},
    headers: ['ID', 'TITLE', 'STATUS', 'WORKFLOW', 'ACTIVE', 'PAUSED', 'UPDATED'],
  },
]

async function startEndpoint(responseBody: unknown): Promise<Endpoint> {
  const requests: Endpoint['requests'] = []
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const text = Buffer.concat(chunks).toString('utf8')
    requests.push({
      method: request.method ?? '',
      path: request.url ?? '',
      body: text ? JSON.parse(text) : undefined,
    })
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify(responseBody))
  })
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('list endpoint did not bind TCP')
  const endpoint: Endpoint = {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () => {
      server.closeAllConnections()
      return new Promise<void>((resolveClose, reject) =>
        server.close((error) => (error ? reject(error) : resolveClose())),
      )
    },
  }
  endpoints.push(endpoint)
  return endpoint
}

async function runCli(
  serverUrl: string,
  args: string[],
  json: boolean,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const context = encodeSessionContext({
    serverUrl,
    daemonUrl: 'http://127.0.0.1:1',
    sessionId: 'session-list-output',
    agentId: 'agent-list-output',
    taskId: TASK_ID,
  })
  const cwd = mkdtempSync(join(tmpdir(), 'cli-list-output-'))
  try {
    return await new Promise((resolveRun, reject) => {
      const child = spawn(
        BIN,
        [...(json ? ['--json'] : []), '--session-context', context, ...args],
        {
          cwd,
          env: { PATH: process.env.PATH ?? '' },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      )
      const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000)
      let stdout = ''
      let stderr = ''
      child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
      child.on('error', reject)
      child.on('close', (status) => {
        clearTimeout(timeout)
        resolveRun({ status, stdout, stderr })
      })
    })
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

function expectRequest(endpoint: Endpoint, testCase: ListCase): void {
  expect(endpoint.requests).toEqual([{ method: 'POST', path: testCase.path, body: testCase.body }])
}

afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()))
})

describe('compiled CLI list output', () => {
  it.each(LIST_CASES)('$name renders an empty envelope as an empty table', async (testCase) => {
    const endpoint = await startEndpoint({ items: [] })

    const result = await runCli(endpoint.url, testCase.args, false)

    expect(result.status).toBe(0)
    expect(result.stdout.trim()).toBe('(无数据)')
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })

  it.each(LIST_CASES)('$name renders envelope items as table rows', async (testCase) => {
    const rowId = `row-${testCase.name.replace(' ', '-')}`
    const endpoint = await startEndpoint({ items: [{ id: rowId }] })

    const result = await runCli(endpoint.url, testCase.args, false)

    expect(result.status).toBe(0)
    for (const header of testCase.headers) expect(result.stdout).toContain(header)
    expect(result.stdout).toContain(rowId)
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })

  it.each(LIST_CASES)('$name preserves the raw Server envelope with --json', async (testCase) => {
    const responseBody = { items: [{ id: `json-${testCase.name.replace(' ', '-')}` }] }
    const endpoint = await startEndpoint(responseBody)

    const result = await runCli(endpoint.url, testCase.args, true)

    expect(result.status).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(responseBody)
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })
})
