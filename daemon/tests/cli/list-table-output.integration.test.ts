import { createServer } from 'node:http'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { encodeSessionContext } from '../../src/session-context'

const TASK_ID = 1025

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
    args: ['comment', 'list', '--task-id', String(TASK_ID)],
    path: '/api/comment/list',
    body: { taskId: 1025 },
    headers: ['ID', 'AUTHOR', 'CONTENT', 'CREATED'],
  },
  {
    name: 'credential list',
    args: ['credential', 'list'],
    path: '/api/credential/list',
    body: {},
    headers: ['ID', 'NAME', 'REPO', 'AUTO', 'DESCRIPTION', 'FILES', 'UPDATED'],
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
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((error) => (error ? reject(error) : resolveClose()))
        server.closeAllConnections()
      }),
  }
  endpoints.push(endpoint)
  return endpoint
}

async function runListCli(
  serverUrl: string,
  args: string[],
  json: boolean,
): Promise<Awaited<ReturnType<typeof runCli>>> {
  const context = encodeSessionContext({
    serverUrl,
    daemonUrl: 'http://127.0.0.1:1',
    sessionId: 810447,
    agentId: 720410,
    taskId: TASK_ID,
    computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  })
  return runCli({
    argv: [...(json ? ['--json'] : []), ...args],
    env: { BEECODEAI_SESSION_CONTEXT: context },
    fetch,
  })
}

function expectRequest(endpoint: Endpoint, testCase: ListCase): void {
  const expected = [{ method: 'POST', path: testCase.path, body: testCase.body }]
  // credential list 额外解析归属代码库名称
  if (testCase.name === 'credential list')
    expected.push({ method: 'POST', path: '/api/repo/list', body: {} })
  const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path)
  expect([...endpoint.requests].sort(byPath)).toEqual([...expected].sort(byPath))
}

afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()))
})

describe('compiled CLI list output', () => {
  it.each(LIST_CASES)('$name renders an empty envelope as an empty table', async (testCase) => {
    const endpoint = await startEndpoint({ items: [] })

    const result = await runListCli(endpoint.url, testCase.args, false)

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('(无数据)')
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })

  it.each(LIST_CASES)('$name renders envelope items as table rows', async (testCase) => {
    const rowId = `row-${testCase.name.replace(' ', '-')}`
    const endpoint = await startEndpoint({ items: [{ id: rowId }] })

    const result = await runListCli(endpoint.url, testCase.args, false)

    expect(result.exitCode).toBe(0)
    for (const header of testCase.headers) expect(result.stdout).toContain(header)
    expect(result.stdout).toContain(rowId)
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })

  it.each(LIST_CASES)('$name preserves the raw Server envelope with --json', async (testCase) => {
    const responseBody = { items: [{ id: `json-${testCase.name.replace(' ', '-')}` }] }
    const endpoint = await startEndpoint(responseBody)

    const result = await runListCli(endpoint.url, testCase.args, true)

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(responseBody)
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })
})
