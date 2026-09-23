import { createServer } from 'node:http'
import { decode } from '@toon-format/toon'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'
import { encodeSessionContext } from '../../src/session-context'

const TASK_ID = 1025

type ListCase = {
  name: string
  args: string[]
  path: string
  body: Record<string, unknown>
  /** 该用例返回的 item 需要带上的额外字段（如 comment 的类型判定）。 */
  item?: Record<string, unknown>
}

type Endpoint = {
  url: string
  requests: Array<{ method: string; path: string; body: unknown }>
  close(): Promise<void>
}

const endpoints: Endpoint[] = []

const LIST_CASES: ListCase[] = [
  { name: 'agent list', args: ['agent', 'list'], path: '/api/agent/list', body: {} },
  { name: 'collection list', args: ['collection', 'list'], path: '/api/collection/list', body: {} },
  {
    name: 'comment list',
    args: ['comment', 'list', '--task-id', String(TASK_ID)],
    path: '/api/task/getEvents',
    body: { taskId: 1025 },
    item: { type: 'comment' },
  },
  { name: 'credential list', args: ['credential', 'list'], path: '/api/credential/list', body: {} },
  {
    name: 'model-provider list',
    args: ['model-provider', 'list'],
    path: '/api/modelProvider/list',
    body: {},
  },
  { name: 'repo list', args: ['repo', 'list'], path: '/api/repo/list', body: {} },
  {
    name: 'session list',
    args: ['session', 'list'],
    path: '/api/session/list',
    body: { taskId: TASK_ID },
  },
  {
    name: 'task list',
    args: ['task', 'list'],
    path: '/api/task/list',
    body: { status: 'open', limit: 50 },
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
  expect(endpoint.requests).toEqual([{ method: 'POST', path: testCase.path, body: testCase.body }])
}

afterEach(async () => {
  await Promise.all(endpoints.splice(0).map((endpoint) => endpoint.close()))
})

describe('CLI list default output', () => {
  it.each(LIST_CASES)('$name prints an empty envelope as TOON', async (testCase) => {
    const endpoint = await startEndpoint({ items: [] })

    const result = await runListCli(endpoint.url, testCase.args, false)

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('items: []')
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })

  it.each(LIST_CASES)('$name projects envelope items as TOON data', async (testCase) => {
    const rowId = `row-${testCase.name.replace(' ', '-')}`
    const endpoint = await startEndpoint({ items: [{ id: rowId, ...testCase.item }] })

    const result = await runListCli(endpoint.url, testCase.args, false)

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as { items: Array<{ id: string }> }
    expect(decoded.items[0]?.id).toBe(rowId)
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })

  it.each(LIST_CASES)('$name preserves the raw Server envelope with --json', async (testCase) => {
    const responseBody = {
      items: [{ id: `json-${testCase.name.replace(' ', '-')}`, ...testCase.item }],
    }
    const endpoint = await startEndpoint(responseBody)

    const result = await runListCli(endpoint.url, testCase.args, true)

    expect(result.exitCode).toBe(0)
    expect(JSON.parse(result.stdout)).toEqual(responseBody)
    expect(result.stderr).toBe('')
    expectRequest(endpoint, testCase)
  })
})
