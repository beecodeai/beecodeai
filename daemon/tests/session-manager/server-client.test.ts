import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionServerClient } from '../../src/session-manager/server-client'

const validContext = {
  session: { id: 's1', taskId: 't1', agentId: 'a1', computerId: 'c1' },
  agent: {
    id: 'a1',
    computerId: 'c1',
    displayName: 'Agent',
    description: '',
    providerId: 'p1',
    runtimeType: 'claude',
    builtinModel: '',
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
    credentialIds: ['cred1'],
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
  referencedRepos: [],
  memories: [
    {
      id: 1,
      agentId: 'a1',
      content: 'memory',
      maintainedBy: 'agent',
      createdAt: 1,
      updatedAt: 2,
    },
  ],
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => vi.unstubAllGlobals())

describe('SessionServerClient', () => {
  it('accepts canonical context with future fields and verifies the ensured relationship and computer', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ ...validContext, futureExtension: true })),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })
    await expect(
      client.getExecutionContext({ sessionId: 's1', taskId: 't1', agentId: 'a1' }),
    ).resolves.toEqual(validContext)
  })

  it('accepts canonical systemTest placement without user-owned assets', async () => {
    const systemTestContext = {
      ...validContext,
      task: { ...validContext.task, repoId: '__system_test__', credentialIds: [] },
      repo: {
        ...validContext.repo,
        id: '__system_test__',
        repoType: 'systemTest',
        computerId: null,
        gitUrl: null,
        branch: null,
        localPath: null,
        credentialIds: [],
        initSh: null,
      },
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(systemTestContext)),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })

    await expect(
      client.getExecutionContext({ sessionId: 's1', taskId: 't1', agentId: 'a1' }),
    ).resolves.toEqual(systemTestContext)
  })

  it.each([
    [
      'relationship mismatch',
      { ...validContext, session: { ...validContext.session, taskId: 'other' } },
    ],
    [
      'computer mismatch',
      { ...validContext, agent: { ...validContext.agent, computerId: 'other' } },
    ],
    [
      'missing referenced repo',
      { ...validContext, task: { ...validContext.task, referencedRepoIds: ['rr1'] } },
    ],
    [
      'reordered referenced repos',
      {
        ...validContext,
        task: { ...validContext.task, referencedRepoIds: ['rr1', 'rr2'] },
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
        task: { ...validContext.task, referencedRepoIds: ['rr1'] },
        referencedRepos: [
          {
            ...validContext.repo,
            id: 'rr1',
            repoType: 'local_path',
            computerId: 'other',
            localPath: '/repo',
          },
        ],
      },
    ],
    [
      'memory agent mismatch',
      {
        ...validContext,
        memories: [
          { ...validContext.memories[0], agentId: 'other', content: 'MEMORY_CANARY_SECRET' },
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
      computerId: 'c1',
    })
    const error = await client
      .getExecutionContext({ sessionId: 's1', taskId: 't1', agentId: 'a1' })
      .catch((value) => value)
    expect(String(error)).toContain('Invalid execution context')
    expect(String(error)).not.toContain('MEMORY_CANARY_SECRET')
  })

  it.each([
    ['task', { sessionId: 's1', taskId: 'other', agentId: 'a1' }],
    ['agent', { sessionId: 's1', taskId: 't1', agentId: 'other' }],
  ])('rejects an active %s relationship mismatch', async (_field, request) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json(validContext)),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })

    await expect(client.getExecutionContext(request)).rejects.toThrow('Invalid execution context')
  })

  it('strictly validates credential materialization without exposing secret values in errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          credentialId: 'cred1',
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
      computerId: 'c1',
    })
    const error = await client.materializeCredential('s1', 'cred1').catch((value) => value)
    expect(String(error)).toContain('Invalid credential materialization')
    expect(String(error)).not.toContain('CANARY_SECRET')
  })

  it('accepts canonical materialization responses with future fields', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        json({ credentialId: 'cred1', envText: '', files: [], futureExtension: true }),
      )
      .mockResolvedValueOnce(
        json({ providerId: 'p1', env: { API_KEY: 'secret' }, futureExtension: true }),
      )
    vi.stubGlobal('fetch', fetch)
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })
    await expect(client.materializeCredential('s1', 'cred1')).resolves.toEqual({
      credentialId: 'cred1',
      envText: '',
      files: [],
    })
    await expect(client.materializeProvider('s1', 'p1')).resolves.toEqual({
      providerId: 'p1',
      env: { API_KEY: 'secret' },
    })
  })

  it.each([
    [
      'too many entries',
      Object.fromEntries(Array.from({ length: 129 }, (_, index) => [`KEY_${index}`, 'x'])),
    ],
    ['oversized value', { API_KEY: 'x'.repeat(100 * 1024 + 1) }],
    [
      'oversized total',
      Object.fromEntries(
        Array.from({ length: 11 }, (_, index) => [`KEY_${index}`, 'x'.repeat(100 * 1024)]),
      ),
    ],
    ['dangerous __proto__ key', JSON.parse('{"__proto__":"x"}')],
    ['dangerous prototype key', { prototype: 'x' }],
    ['dangerous constructor key', { constructor: 'x' }],
  ])('rejects invalid provider env: %s', async (_name, env) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ providerId: 'p1', env })),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })
    const error = await client.materializeProvider('s1', 'p1').catch((value) => value)
    expect(String(error)).toContain('Invalid provider materialization')
    expect(String(error)).not.toContain('x'.repeat(100))
  })

  it('accepts a matching status acknowledgement with future response fields', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        json({
          status: 'acknowledged',
          sessionId: 's1',
          observedStatus: 'ended',
          futureExtension: true,
        }),
      ),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })
    await expect(client.notifyStatusChanged('s1')).resolves.toEqual({
      status: 'acknowledged',
      sessionId: 's1',
      observedStatus: 'ended',
    })
  })

  it('validates provider and status acknowledgement IDs exactly', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(json({ providerId: 'p1', env: { API_KEY: 'secret' } }))
      .mockResolvedValueOnce(
        json({ status: 'acknowledged', sessionId: 'other', observedStatus: 'idle' }),
      )
    vi.stubGlobal('fetch', fetch)
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })
    await expect(client.materializeProvider('s1', 'p1')).resolves.toEqual({
      providerId: 'p1',
      env: { API_KEY: 'secret' },
    })
    await expect(client.notifyStatusChanged('s1')).rejects.toThrow('Invalid status acknowledgement')
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ sessionId: 's1' })
  })

  it('fails closed on disconnects and malformed non-2xx envelopes', async () => {
    const fetch = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(json({ error: 'bad' }, 503))
    vi.stubGlobal('fetch', fetch)
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
    })
    await expect(
      client.getExecutionContext({ sessionId: 's1', taskId: 't1', agentId: 'a1' }),
    ).rejects.toThrow('Server request failed')
    await expect(client.materializeProvider('s1', 'p1')).rejects.toThrow('Malformed Server error')
  })
})

describe('SessionServerClient task event catch-up', () => {
  const event = {
    id: 7,
    taskId: 't1',
    type: 'comment',
    authorId: null,
    authorType: 'human',
    authorTaskId: null,
    createdAt: 3,
    content: 'hello',
  }

  it('posts only the per-request cursor and accepts canonical pages with future fields', async () => {
    const request = vi.fn(async () =>
      json({
        agentIds: ['a1'],
        items: [{ ...event, futureExtension: true }],
        readThroughEventId: 7,
        hasMore: false,
        futureExtension: true,
      }),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
      fetch: request,
    })

    await expect(client.catchUpTaskEvents('s1', 5, 100)).resolves.toEqual({
      agentIds: ['a1'],
      items: [event],
      readThroughEventId: 7,
      hasMore: false,
    })
    expect(request).toHaveBeenCalledOnce()
    expect(JSON.parse(request.mock.calls[0][1]!.body as string)).toEqual({
      sessionId: 's1',
      afterEventId: 5,
      limit: 100,
    })
    expect(request.mock.calls[0][0]).toBe(
      'https://server.example/api/daemon/session/taskEventsCatchUp',
    )
  })

  it('accepts the Server assign_role event without a previous role holder', async () => {
    const { content: _content, ...eventBase } = event
    const canonical = {
      ...eventBase,
      type: 'agents_updated',
      changes: [{ action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'a2' }],
    }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
      fetch: async () =>
        json({ agentIds: ['a1'], items: [canonical], readThroughEventId: 7, hasMore: false }),
    })
    await expect(client.catchUpTaskEvents('s1', 0, 100)).resolves.toEqual({
      agentIds: ['a1'],
      items: [
        {
          ...canonical,
          changes: [
            { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'a2' },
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
      changes: [{ action: 'assign_agent', agentId: 'a2', futureExtension: true }],
      futureExtension: true,
    }
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
      fetch: async () =>
        json({ agentIds: ['a1'], items: [canonical], readThroughEventId: 7, hasMore: false }),
    })
    await expect(client.catchUpTaskEvents('s1', 0, 100)).resolves.toEqual({
      agentIds: ['a1'],
      items: [
        {
          ...canonical,
          changes: [{ action: 'assign_agent', agentId: 'a2' }],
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
        agentIds: ['a1'],
        items: [{ ...event, authorType: 'agent', authorId: 'a1', authorTaskId: null }],
        readThroughEventId: 7,
        hasMore: false,
      },
    ],
    [
      'system author with an authorId',
      {
        agentIds: ['a1'],
        items: [{ ...event, authorType: 'system', authorId: 'system' }],
        readThroughEventId: 7,
        hasMore: false,
      },
    ],
    [
      'unknown event type',
      {
        agentIds: ['a1'],
        items: [{ ...event, type: 'future' }],
        readThroughEventId: 7,
        hasMore: false,
      },
    ],
    [
      'malformed nested pull request link',
      {
        agentIds: ['a1'],
        items: [{ ...event, pullRequestLinks: [{ href: 42 }] }],
        readThroughEventId: 7,
        hasMore: false,
      },
    ],
    [
      'unsafe read-through',
      {
        agentIds: ['a1'],
        items: [],
        readThroughEventId: Number.MAX_SAFE_INTEGER + 1,
        hasMore: false,
      },
    ],
  ])('fails closed for malformed catch-up response: %s', async (_name, response) => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
      fetch: async () => json(response),
    })
    await expect(client.catchUpTaskEvents('s1', 0, 100)).rejects.toThrow(
      'Invalid task event catch-up response',
    )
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
        computerId: 'c1',
        fetch: request,
      })
      await expect(client.catchUpTaskEvents('s1', after, limit)).rejects.toThrow(
        'Invalid task event catch-up request',
      )
      expect(request).not.toHaveBeenCalled()
    },
  )
})

describe('SessionServerClient attachment download', () => {
  const ref = 'attachment://20260813/0198a123-4567-7890-abcd-ef0123456789.txt'

  it('downloads exact bytes from the direct Attachment path', async () => {
    const request = vi.fn(
      async () =>
        new Response(Buffer.from('hello'), {
          status: 200,
          headers: { 'content-type': 'text/plain', 'content-length': '5' },
        }),
    )
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
      fetch: request,
    })

    await expect(client.downloadAttachment(ref)).resolves.toEqual({
      bytes: Buffer.from('hello'),
      contentLength: 5,
      filename: '0198a123-4567-7890-abcd-ef0123456789.txt',
      mediaType: 'text/plain',
    })
    expect(request.mock.calls[0][0]).toBe(
      'https://server.example/api/attachment/20260813/0198a123-4567-7890-abcd-ef0123456789.txt',
    )
    expect(request.mock.calls[0][1]).toMatchObject({ method: 'GET' })
    expect(request.mock.calls[0][1]).not.toHaveProperty('body')
  })

  it('rejects a structured Server error without treating it as binary', async () => {
    const client = new SessionServerClient({
      serverUrl: 'https://server.example',
      computerId: 'c1',
      fetch: async () => json({ code: 'AttachmentNotFound', message: 'missing' }, 404),
    })
    await expect(client.downloadAttachment(ref)).rejects.toThrow(
      'Server request rejected: AttachmentNotFound',
    )
  })
})
