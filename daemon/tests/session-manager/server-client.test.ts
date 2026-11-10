import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SERVER_REQUEST_TIMEOUT_MS,
  ServerRequestError,
  ServerRequestTimeoutError,
  SessionServerClient,
} from '../../src/session-manager/server-client'

const validContext = {
  session: { id: 335153, taskId: 1013, agentId: 603396, computerId: 859458 },
  agent: {
    id: 603396,
    computerId: 859458,
    name: 'Agent',
    description: '',
    providerId: 462068,
    runtimeType: 'claude',
    builtinModel: '',
    modelId: 'claude-sonnet-4-5',
    modelApi: 'anthropic.messages',
    reasoningEffort: null,
    order: null,
    createdAt: 1,
    updatedAt: 2,
  },
  task: {
    id: 1013,
    repoId: 323794,
    teamId: 1,
    teamName: '测试团队',
    title: 'Task',
    description: '',
    status: 'open',
    agentIds: [603396],
    pausedAgentIds: [],
    executorAgentId: 603396,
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
    credentialIds: [138918],
    referencedRepoIds: [],
    autoFollowUpEnabled: false,
    autoFollowUpLastActivityAt: null,
  },
  repo: {
    id: 323794,
    name: 'Repo',
    repoType: 'git',
    computerId: null,
    gitUrl: 'git@example/repo.git',
    branch: 'main',
    localPath: null,
    description: null,
    subdirectory: null,
    allowInitScript: false,
    initSh: null,
    workdirCacheJson: '{"version":1,"entries":[]}',
    createdAt: 1,
    updatedAt: 2,
  },
  referencedRepos: [],
  agentMemory: `<memory_scope scope="agent">
  <memory id="1">
    memory
  </memory>
</memory_scope>`,
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('SessionServerClient', () => {
  it('accepts only the canonical Session binding for this Daemon', async () => {
    const request = vi.fn(async () =>
      json({ sessionId: 335153, taskId: 1013, agentId: 603396, computerId: 859458 }),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: request,
    })

    await expect(client.getSessionBinding(335153)).resolves.toEqual({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      computerId: 859458,
    })
    expect(request.mock.calls[0]?.[0]).toBe('https://server.example/api/daemon/session/binding/get')
    expect(new Headers(request.mock.calls[0]?.[1]?.headers).get('authorization')).toBe(
      'Computer 859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    )
    expect(JSON.parse(request.mock.calls[0]?.[1]?.body as string)).toEqual({ sessionId: 335153 })
  })

  it('drops unexpected fields from the Session binding before it crosses the boundary', async () => {
    const request = vi.fn(async () =>
      json({
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        computerId: 859458,
        memory: 'must-not-cross-the-boundary',
      }),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: request,
    })

    await expect(client.getSessionBinding(335153)).resolves.toEqual({
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
      computerId: 859458,
    })
  })

  it.each([
    ['session mismatch', { sessionId: 335154, taskId: 1013, agentId: 603396, computerId: 859458 }],
    ['computer mismatch', { sessionId: 335153, taskId: 1013, agentId: 603396, computerId: 1 }],
  ])('rejects an invalid Session binding: %s', async (_name, response) => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () => json(response),
    })

    await expect(client.getSessionBinding(335153)).rejects.toThrow('Invalid Session binding')
  })

  it('preserves canonical Server error codes for resource classification', async () => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () => json({ code: 'ObjectNotFound', message: 'secret remote body' }, 404),
    })

    const error = await client.materializeCredential(335153, 138918).catch((value) => value)
    expect(error).toBeInstanceOf(ServerRequestError)
    expect(error).toMatchObject({ code: 'ObjectNotFound', status: 404 })
  })

  it('preserves a valid Server error envelope despite an incorrect Content-Type', async () => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        new Response(JSON.stringify({ code: 'ObjectNotFound', message: 'missing' }), {
          status: 418,
          headers: { 'content-type': 'text/plain' },
        }),
    })

    await expect(client.materializeCredential(335153, 138918)).rejects.toMatchObject({
      code: 'ObjectNotFound',
      message: 'missing',
      status: 418,
    })
  })

  it('preserves source-safe Server business errors without filtering them again', async () => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json(
          {
            code: 'FutureServerBusinessError',
            message: 'safe source detail',
            data: { requestId: 'request-1' },
          },
          500,
        ),
    })

    const error = await client.materializeProvider(335153, 462068).catch((value) => value)
    expect(error).toMatchObject({
      code: 'FutureServerBusinessError',
      message: 'safe source detail',
      data: { requestId: 'request-1' },
    })
  })

  it('accepts canonical context with future fields and verifies the ensured relationship and computer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ ...validContext, futureExtension: true })),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    await expect(
      client.getExecutionContext({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).resolves.toEqual(validContext)
  })

  it('accepts a builtin_gitea repo with a Git URL as a git placement', async () => {
    const builtinContext = {
      ...validContext,
      repo: {
        ...validContext.repo,
        repoType: 'builtin_gitea',
        gitUrl: 'https://gitea.test/beecodeai/repo-323794.git',
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(builtinContext)),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    await expect(
      client.getExecutionContext({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).resolves.toEqual(builtinContext)
  })

  it('posts briefingDue and keeps only the contract fields', async () => {
    const request = vi.fn(async () =>
      json({
        due: true,
        state: 'rework',
        reminder: 'report',
        briefingEventId: 101,
        humanEventId: 100,
        commentsSinceBriefing: 3,
        futureField: 'must-not-cross-the-boundary',
      }),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: request,
    })

    await expect(client.briefingDue(335153)).resolves.toEqual({
      due: true,
      state: 'rework',
      reminder: 'report',
      briefingEventId: 101,
      humanEventId: 100,
      commentsSinceBriefing: 3,
    })
    expect(request.mock.calls[0]?.[0]).toBe('https://server.example/api/daemon/task/briefingDue')
    expect(JSON.parse(request.mock.calls[0]?.[1]?.body as string)).toEqual({ sessionId: 335153 })
  })

  it('rejects a malformed briefingDue response', async () => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () => json({ due: true, state: 'unknown' }),
    })

    await expect(client.briefingDue(335153)).rejects.toThrow('Invalid briefing due response')
  })

  it('rejects a builtin_gitea repo that has no Git URL yet', async () => {
    const creatingContext = {
      ...validContext,
      repo: { ...validContext.repo, repoType: 'builtin_gitea', gitUrl: null },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(creatingContext)),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    await expect(
      client.getExecutionContext({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).rejects.toThrow('Invalid execution context')
  })

  it('rejects a null-repo Task context', async () => {
    const noRepoContext = {
      ...validContext,
      task: { ...validContext.task, repoId: null, credentialIds: [] },
      repo: null,
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(noRepoContext)),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    await expect(
      client.getExecutionContext({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).rejects.toThrow('Invalid execution context')
  })

  it.each([
    [
      'relationship mismatch',
      { ...validContext, session: { ...validContext.session, taskId: 1002 } },
    ],
    [
      'computer mismatch',
      { ...validContext, agent: { ...validContext.agent, computerId: 536641 } },
    ],
    [
      'missing referenced repo',
      { ...validContext, task: { ...validContext.task, referencedRepoIds: [158860] } },
    ],
    [
      'reordered referenced repos',
      {
        ...validContext,
        task: { ...validContext.task, referencedRepoIds: [158860, 288057] },
        referencedRepos: [
          { ...validContext.repo, id: 'rr2' },
          { ...validContext.repo, id: 'rr1' },
        ],
      },
    ],
    [
      'invalid referenced repo placement',
      {
        ...validContext,
        task: { ...validContext.task, referencedRepoIds: [158860] },
        referencedRepos: [
          {
            ...validContext.repo,
            id: 'rr1',
            repoType: 'local_path',
            computerId: 536641,
            localPath: '/repo',
          },
        ],
      },
    ],
  ])('fails closed for invalid context: %s', async (_name, body) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(body)),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    const error = await client
      .getExecutionContext({ sessionId: 335153, taskId: 1013, agentId: 603396 })
      .catch((value) => value)
    expect(String(error)).toContain('Invalid execution context')
  })

  it('includes the failing field path when a required execution context field is missing', async () => {
    const { isRecurring: _omitted, ...taskWithoutIsRecurring } = validContext.task
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ ...validContext, task: taskWithoutIsRecurring })),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    const error = await client
      .getExecutionContext({ sessionId: 335153, taskId: 1013, agentId: 603396 })
      .catch((value) => value)

    expect(String(error)).toContain('Invalid execution context (')
    expect(String(error)).toContain('task.isRecurring')
  })

  it.each([
    ['task', { sessionId: 335153, taskId: 1002, agentId: 603396 }],
    ['agent', { sessionId: 335153, taskId: 1013, agentId: 536641 }],
  ])('rejects an active %s relationship mismatch', async (_field, request) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(validContext)),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    await expect(client.getExecutionContext(request)).rejects.toThrow('Invalid execution context')
  })

  it('strictly validates credential materialization without exposing secret values in errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          credentialId: 138918,
          envText: 'TOKEN=CANARY_SECRET',
          files: [
            {
              name: '../secret',
              contentEncoding: 'utf8',
              content: 'CANARY_SECRET',
              sizeBytes: 13,
            },
          ],
        }),
      ),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    const error = await client.materializeCredential(335153, 138918).catch((value) => value)
    expect(String(error)).toContain('Invalid credential materialization')
    expect(String(error)).not.toContain('CANARY_SECRET')
  })

  it('accepts canonical materialization responses with future fields', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        json({
          credentialId: 138918,
          name: 'Test',
          instructions: '',
          envKeys: [],
          envText: '',
          files: [],
          futureExtension: true,
        }),
      )
      .mockResolvedValueOnce(
        json({
          providerId: 462068,
          apiKey: 'secret',
          baseUrl: 'https://api.example.test',
          modelId: 'test-model',
          modelApi: 'openai.chat',
          reasoningEffort: null,
          futureExtension: true,
        }),
      )
    vi.stubGlobal('fetch', fetch)
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    await expect(client.materializeCredential(335153, 138918)).resolves.toEqual({
      credentialId: 138918,
      name: 'Test',
      instructions: '',
      envKeys: [],
      envText: '',
      files: [],
    })
    await expect(client.materializeProvider(335153, 462068)).resolves.toEqual({
      providerId: 462068,
      apiKey: 'secret',
      baseUrl: 'https://api.example.test',
      modelId: 'test-model',
      modelApi: 'openai.chat',
      reasoningEffort: null,
    })
  })

  it.each([
    ['empty key', { apiKey: '' }],
    ['oversized key', { apiKey: 'x'.repeat(100 * 1024 + 1) }],
    ['invalid URL', { baseUrl: 'not-a-url' }],
    ['unknown API', { modelApi: 'unknown' }],
  ])('rejects invalid provider materialization: %s', async (_name, override) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          providerId: 462068,
          apiKey: 'secret',
          baseUrl: 'https://api.example.test',
          modelId: null,
          modelApi: 'openai.chat',
          reasoningEffort: null,
          ...override,
        }),
      ),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    const error = await client.materializeProvider(335153, 462068).catch((value) => value)
    expect(String(error)).toContain('Invalid provider materialization')
    expect(String(error)).not.toContain('x'.repeat(100))
  })

  it('sends one ordered full Computer heartbeat', async () => {
    const fetch = vi.fn(async () => json({ status: 'acknowledged', reportSeq: 7 }))
    vi.stubGlobal('fetch', fetch)
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })

    await expect(
      client.heartbeat('instance-current', 7, [
        { sessionId: 335153, lastStatus: 'turn_error' },
        { sessionId: 536641, lastStatus: 'ended' },
      ]),
    ).resolves.toEqual({ status: 'acknowledged', reportSeq: 7 })
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      computerId: 859458,
      instanceId: 'instance-current',
      reportSeq: 7,
      sessions: [
        { sessionId: 335153, lastStatus: 'turn_error' },
        { sessionId: 536641, lastStatus: 'ended' },
      ],
    })
  })

  it('validates provider IDs exactly', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(
      json({
        providerId: 462068,
        apiKey: 'secret',
        baseUrl: 'https://api.example.test',
        modelId: null,
        modelApi: 'openai.chat',
        reasoningEffort: null,
      }),
    )
    vi.stubGlobal('fetch', fetch)
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    await expect(client.materializeProvider(335153, 462068)).resolves.toEqual({
      providerId: 462068,
      apiKey: 'secret',
      baseUrl: 'https://api.example.test',
      modelId: null,
      modelApi: 'openai.chat',
      reasoningEffort: null,
    })
  })

  it('fails closed on disconnects and malformed non-2xx envelopes', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(json({ error: 'bad' }, 503))
    vi.stubGlobal('fetch', fetch)
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
    await expect(
      client.getExecutionContext({ sessionId: 335153, taskId: 1013, agentId: 603396 }),
    ).rejects.toThrow('连接服务器失败')
    await expect(client.materializeProvider(335153, 462068)).rejects.toThrow(
      'Malformed Server error',
    )
  })
})

describe('SessionServerClient task event catch-up', () => {
  const event = {
    id: 7,
    taskId: 1013,
    type: 'comment',
    authorId: null,
    authorType: 'user',
    authorTaskId: null,
    createdAt: 3,
    content: 'hello',
  }

  it('posts only the per-request cursor and accepts canonical pages with future fields', async () => {
    const request = vi.fn(async () =>
      json({
        agentIds: [603396],
        agentIdentities: [{ id: 603396, name: 'example' }],
        items: [{ ...event, futureExtension: true }],
        readThroughEventId: 7,
        hasMore: false,
        futureExtension: true,
      }),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: request,
    })

    await expect(client.catchUpTaskEvents(335153, 5, 100)).resolves.toEqual({
      agentIds: [603396],
      agentIdentities: [{ id: 603396, name: 'example' }],
      items: [event],
      readThroughEventId: 7,
      hasMore: false,
    })
    expect(request).toHaveBeenCalledOnce()
    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      sessionId: 335153,
      afterEventId: 5,
      limit: 100,
    })
    expect(request.mock.calls[0][0]).toBe(
      'https://server.example/api/daemon/session/taskEventsCatchUp',
    )
  })

  it('accepts unknown event types for forward compatibility', async () => {
    const future = { ...event, type: 'future_event', futureExtension: { nested: true } }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json({
          agentIds: [603396],
          items: [future],
          readThroughEventId: 7,
          hasMore: false,
        }),
    })

    await expect(client.catchUpTaskEvents(335153, 0, 100)).resolves.toMatchObject({
      items: [future],
      readThroughEventId: 7,
    })
  })

  it('accepts a known event with a future optional value instead of failing the page', async () => {
    const futureAction = { ...event, workflowAction: 'future_action', content: '未来动作' }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json({
          agentIds: [603396],
          items: [futureAction],
          readThroughEventId: 7,
          hasMore: false,
        }),
    })

    await expect(client.catchUpTaskEvents(335153, 0, 100)).resolves.toMatchObject({
      items: [{ type: 'comment', content: '未来动作' }],
      readThroughEventId: 7,
    })
  })

  it('accepts a known event missing its required field instead of failing the page', async () => {
    const { content: _content, ...base } = event
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json({
          agentIds: [603396],
          items: [{ ...base, type: 'comment' }],
          readThroughEventId: 7,
          hasMore: false,
        }),
    })

    await expect(client.catchUpTaskEvents(335153, 0, 100)).resolves.toMatchObject({
      items: [{ type: 'comment' }],
      readThroughEventId: 7,
    })
  })

  it('accepts current Human user IDs and historical null Human authors', async () => {
    const currentHuman = { ...event, authorId: 4017 }
    const historicalHuman = { ...event, id: 8 }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json({
          agentIds: [603396],
          items: [currentHuman, historicalHuman],
          readThroughEventId: 8,
          hasMore: false,
        }),
    })

    await expect(client.catchUpTaskEvents(335153, 0, 100)).resolves.toMatchObject({
      items: [currentHuman, historicalHuman],
      readThroughEventId: 8,
    })
  })

  it('accepts the Server assign_role event without a previous role holder', async () => {
    const { content: _content, ...eventBase } = event
    const canonical = {
      ...eventBase,
      type: 'agents_updated',
      changes: [{ action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 850356 }],
    }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json({
          agentIds: [603396],
          items: [canonical],
          readThroughEventId: 7,
          hasMore: false,
        }),
    })
    await expect(client.catchUpTaskEvents(335153, 0, 100)).resolves.toEqual({
      agentIds: [603396],
      agentIdentities: [],
      items: [
        {
          ...canonical,
          changes: [
            { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 850356 },
          ],
        },
      ],
      readThroughEventId: 7,
      hasMore: false,
    })
  })

  it('accepts canonical agents_updated history with future fields', async () => {
    const { content: _content, ...eventBase } = event
    const canonical = {
      ...eventBase,
      type: 'agents_updated',
      changes: [{ action: 'assign_agent', agentId: 28826, futureExtension: true }],
      futureExtension: true,
    }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json({
          agentIds: [603396],
          items: [canonical],
          readThroughEventId: 7,
          hasMore: false,
        }),
    })
    await expect(client.catchUpTaskEvents(335153, 0, 100)).resolves.toEqual({
      agentIds: [603396],
      agentIdentities: [],
      items: [
        {
          ...canonical,
          changes: [{ action: 'assign_agent', agentId: 28826 }],
          futureExtension: undefined,
        },
      ],
      readThroughEventId: 7,
      hasMore: false,
    })
  })

  it.each([
    [
      'agent author without authorTaskId',
      {
        agentIds: [603396],
        items: [{ ...event, authorType: 'agent', authorId: 603396, authorTaskId: null }],
        readThroughEventId: 7,
        hasMore: false,
      },
    ],
    [
      'system author with an authorId',
      {
        agentIds: [603396],
        items: [{ ...event, authorType: 'system', authorId: 435261 }],
        readThroughEventId: 7,
        hasMore: false,
      },
    ],
    [
      'human author with an Agent Task identity',
      {
        agentIds: [603396],
        items: [{ ...event, authorId: 4017, authorTaskId: 1013 }],
        readThroughEventId: 7,
        hasMore: false,
      },
    ],
    [
      'unsafe read-through',
      {
        agentIds: [603396],
        items: [],
        readThroughEventId: Number.MAX_SAFE_INTEGER + 1,
        hasMore: false,
      },
    ],
  ])('fails closed for malformed catch-up response: %s', async (_name, response) => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () => json(response),
    })
    await expect(client.catchUpTaskEvents(335153, 0, 100)).rejects.toThrow(
      'Invalid task event catch-up response',
    )
  })

  it('accepts a malformed nested pull request link, keeping the comment body', async () => {
    const malformed = { ...event, pullRequestLinks: [{ href: 42 }] }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      fetch: async () =>
        json({
          agentIds: [603396],
          items: [malformed],
          readThroughEventId: 7,
          hasMore: false,
        }),
    })

    await expect(client.catchUpTaskEvents(335153, 0, 100)).resolves.toMatchObject({
      items: [{ type: 'comment', content: 'hello' }],
      readThroughEventId: 7,
    })
  })

  it.each([
    [-1, 100],
    [0, 0],
    [0, 501],
  ])(
    'rejects invalid catch-up request cursor=%s limit=%s before transport',
    async (after, limit) => {
      const request = vi.fn()
      const client = new SessionServerClient({
        serverUrl: 'https://server.example',
        computerId: 859458,
        fetch: request,
      })
      await expect(client.catchUpTaskEvents(335153, after, limit)).rejects.toThrow(
        'Invalid task event catch-up request',
      )
      expect(request).not.toHaveBeenCalled()
    },
  )
})
describe('SessionServerClient timeout budget', () => {
  function abortAwareFetch(response?: (signal?: AbortSignal | null) => Response): typeof fetch {
    return ((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
        if (response) resolve(response(init?.signal))
      })) as typeof fetch
  }

  it('defaults to the shared 20 second budget', () => {
    expect(DEFAULT_SERVER_REQUEST_TIMEOUT_MS).toBe(20_000)
  })

  it('classifies a header wait timeout as a server request timeout', async () => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      timeoutMs: 20,
      fetch: abortAwareFetch(),
    })
    await expect(client.materializeProvider(335153, 462068)).rejects.toThrow(
      ServerRequestTimeoutError,
    )
    await expect(client.materializeProvider(335153, 462068)).rejects.toThrow('连接服务器超时')
  })

  it('classifies a body read timeout as a server response timeout', async () => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 859458,
      computerToken: '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      timeoutMs: 20,
      fetch: abortAwareFetch(
        (signal) =>
          new Response(
            new ReadableStream({
              start(controller) {
                // 头部已返回、body 永不结束：只有 abort 才能让它失败。
                signal?.addEventListener('abort', () => controller.error(new Error('aborted')))
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
      ),
    })
    await expect(client.materializeProvider(335153, 462068)).rejects.toThrow(
      ServerRequestTimeoutError,
    )
  })
})
