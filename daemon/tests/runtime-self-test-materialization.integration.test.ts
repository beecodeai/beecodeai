import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRuntimeSelfTestOperations } from '../src/services/runtime-self-test'
import { SessionServerClient } from '../src/session-manager/server-client'

const servers: ReturnType<typeof createServer>[] = []
const context = {
  session: { id: 's1', taskId: 't1', agentId: 'a1', computerId: 'c1' },
  agent: {
    id: 'a1',
    computerId: 'c1',
    displayName: 'Agent',
    description: '',
    providerId: 'p1',
    runtimeType: 'claude',
    builtinModel: '',
    message_delivery_script: null,
    order: null,
    createdAt: 1,
    updatedAt: 2,
  },
  task: {
    id: 't1',
    num: 1,
    repoId: 'r1',
    title: 'Task',
    description: '',
    status: 'open',
    agentIds: ['a1'],
    pausedAgentIds: [],
    executorAgentId: 'a1',
    reviewerAgentId: null,
    lastEventId: 0,
    relatedIds: [],
    createdAt: 1,
    updatedAt: 2,
    closedAt: null,
    isRecurring: false,
    recurrenceRule: null,
    dtstart: null,
    lastTriggeredAt: null,
    recurringAgentIds: [],
    nextRunAt: null,
    workflowStage: 'developing',
    privilegedMode: false,
    credentialIds: [],
    referencedRepoIds: [],
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
  },
  repo: {
    id: 'r1',
    repoType: 'git',
    computerId: null,
    gitUrl: 'git@example/repo.git',
    branch: 'main',
    localPath: null,
    description: null,
    subdirectory: null,
    allowInitScript: false,
    initSh: null,
    workdirCacheJson: null,
    credentialIds: [],
    createdAt: 1,
    updatedAt: 2,
  },
  memories: [],
}

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
})

describe('Runtime self-test host materialization', () => {
  it('uses strict Server materialize requests and keeps secret out of the Daemon result', async () => {
    const secret = 'MATERIALIZED_SECRET_CANARY'
    const requests: Array<{ path: string; body: unknown }> = []
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk))
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      requests.push({ path: request.url ?? '', body })
      response.writeHead(200, { 'content-type': 'application/json' })
      if (request.url === '/api/daemon/executionContext/get') response.end(JSON.stringify(context))
      else if (request.url === '/api/daemon/provider/materialize') {
        response.end(JSON.stringify({ providerId: 'p1', env: { OPENAI_API_KEY: secret } }))
      } else response.end(JSON.stringify({ code: 'UnexpectedRoute' }))
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('fake Server did not bind')
    const client = new SessionServerClient({
      serverUrl: `http://127.0.0.1:${address.port}`,
      computerId: 'c1',
    })
    const testProvider = vi.fn(async (env: Record<string, string>) => {
      expect(env).toEqual({ OPENAI_API_KEY: secret })
      return { results: [] }
    })
    const operations = createRuntimeSelfTestOperations({ server: () => client, testProvider })

    const result = await operations.agentSelfTest('s1', 'a1')
    expect(result).toEqual({ agentId: 'a1', results: [] })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(requests).toEqual([
      { path: '/api/daemon/executionContext/get', body: { sessionId: 's1', agentId: 'a1' } },
      { path: '/api/daemon/provider/materialize', body: { sessionId: 's1', providerId: 'p1' } },
    ])
  })
})
