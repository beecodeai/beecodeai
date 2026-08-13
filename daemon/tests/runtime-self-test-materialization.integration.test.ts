import { createServer } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRuntimeSelfTestOperations } from '../src/services/runtime-self-test'
import { SessionServerClient } from '../src/session-manager/server-client'

const servers: ReturnType<typeof createServer>[] = []
const context = {
  session: { id: 's1', task_id: 't1', agent_id: 'a1', computer_id: 'c1' },
  agent: {
    id: 'a1',
    computer_id: 'c1',
    display_name: 'Agent',
    description: '',
    provider_id: 'p1',
    runtime_type: 'claude',
    builtin_model: '',
    message_delivery_script: null,
    order: null,
    created_at: 1,
    updated_at: 2,
  },
  task: {
    id: 't1',
    num: 1,
    repo_id: 'r1',
    title: 'Task',
    description: '',
    status: 'open',
    agent_ids: ['a1'],
    paused_agent_ids: [],
    executor_agent_id: 'a1',
    reviewer_agent_id: null,
    last_event_id: 0,
    related_ids: [],
    created_at: 1,
    updated_at: 2,
    closed_at: null,
    is_recurring: false,
    recurrence_rule: null,
    dtstart: null,
    last_triggered_at: null,
    recurring_agent_ids: [],
    next_run_at: null,
    workflow_stage: 'developing',
    privileged_mode: false,
    credential_ids: [],
    referenced_repo_ids: [],
    auto_follow_up_enabled: false,
    auto_follow_up_last_activity_at: null,
  },
  repo: {
    id: 'r1',
    repo_type: 'git',
    computer_id: null,
    git_url: 'git@example/repo.git',
    branch: 'main',
    local_path: null,
    description: null,
    subdirectory: null,
    allow_init_script: false,
    init_sh: null,
    workdir_cache_json: null,
    credential_ids: [],
    created_at: 1,
    updated_at: 2,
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
      if (request.url === '/api/daemon/execution-context/get') response.end(JSON.stringify(context))
      else if (request.url === '/api/daemon/provider/materialize') {
        response.end(JSON.stringify({ provider_id: 'p1', env: { OPENAI_API_KEY: secret } }))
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
    expect(result).toEqual({ agent_id: 'a1', results: [] })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(requests).toEqual([
      { path: '/api/daemon/execution-context/get', body: { session_id: 's1', agent_id: 'a1' } },
      { path: '/api/daemon/provider/materialize', body: { session_id: 's1', provider_id: 'p1' } },
    ])
  })
})
