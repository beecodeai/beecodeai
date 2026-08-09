/**
 * handlers/comment.ts 单元测试 — list/create
 *
 * 新设计：mentioned_agent_ids 由后端从 content 中自动提取（mention:// 协议链接）。
 * 任务引用也由后端自动提取并创建 tasks_linked 事件。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const sessionCoordinator = vi.hoisted(() => ({
  onTaskEventsCommitted: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/db/tasks.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/tasks.js')>()
  return {
    ...actual,
    getTask: vi.fn(),
  }
})

vi.mock('../../src/db/database.js', () => ({
  getDatabase: vi.fn(() => ({ transaction: (fn: (tx: unknown) => unknown) => fn({}) })),
}))

vi.mock('../../src/handlers/task-event.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/handlers/task-event.js')>()
  const handle = vi.fn().mockImplementation(async (event) => ({ ...event, id: 1 }))
  return {
    ...actual,
    handleTaskEvent: handle,
    handleTaskEventSync: vi.fn().mockImplementation((event) => {
      handle(event)
      return { ...event, id: 1 }
    }),
    listCommentEvents: vi.fn(),
    listCommentEventsForWire: vi.fn(),
  }
})

vi.mock('../../src/services/task-storage-capacity.js', () => ({
  assertTaskStorageCanCreate: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/services/system-comment.js', () => ({
  writeSystemComment: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/services/message-delivery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/services/message-delivery.js')>()
  return {
    ...actual,
    deliverMessageToExternalAgents: vi.fn(),
    runMessageDeliveryScript: vi.fn().mockResolvedValue(undefined),
  }
})

vi.mock('../../src/services/task-session-coordinator.js', () => ({
  getTaskSessionCoordinator: vi.fn(() => sessionCoordinator),
  coordinateCommittedTaskEvents: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/handlers/broadcast.js', () => ({
  broadcastTaskEvent: vi.fn(),
}))

vi.mock('../../src/db/agents.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/agents.js')>()
  return {
    ...actual,
    getAgent: vi.fn((_db, id: string) => ({
      id,
      display_name: id,
      provider_id: '',
      description: '',
      runtime_type: 'claude',
      order: null,
      created_at: 0,
      updated_at: 0,
    })),
    listAgentsByIds: vi.fn((_db, ids: string[]) =>
      ids.map((id) => getAgent(_db, id)).filter((a): a is NonNullable<typeof a> => a != null),
    ),
  }
})

vi.mock('../../src/db/sessions.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/sessions.js')>()
  return {
    ...actual,
    listSessions: vi.fn(() => []),
  }
})

import { getAgent } from '../../src/db/agents'
import { listSessions } from '../../src/db/sessions'
import { getTask } from '../../src/db/tasks'
import { broadcastTaskEvent } from '../../src/handlers/broadcast'
import { handleCommentCreate, handleCommentList } from '../../src/handlers/comment'
import {
  handleTaskEvent,
  handleTaskEventSync,
  listCommentEventsForWire,
} from '../../src/handlers/task-event'
import type { HandlerCtx } from '../../src/rpc'
import {
  deliverMessageToExternalAgents,
  runMessageDeliveryScript,
} from '../../src/services/message-delivery'
import { writeSystemComment } from '../../src/services/system-comment'
import type { SessionRegistry } from '../../src/session/registry'

function makeCtx(): HandlerCtx {
  return {
    registry: {
      registerPlaceholder: vi.fn(),
    } as unknown as SessionRegistry,
    requestId: 'test-request-id',
  }
}

function makeComment(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    repo_id: 'repo1',
    task_id: 'repo1_1',
    author_id: null,
    author_type: 'human',
    content: 'Hello',
    created_at: 0,
    pull_request_links: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getAgent).mockImplementation((_db, id: string) => ({
    id,
    display_name: id,
    provider_id: '',
    builtin_model: '',
    description: '',
    runtime_type: 'claude',
    message_delivery_mode: null,
    message_delivery_script: null,
    order: null,
    created_at: 0,
    updated_at: 0,
  }))
  vi.mocked(runMessageDeliveryScript).mockResolvedValue(undefined)
  sessionCoordinator.onTaskEventsCommitted.mockResolvedValue(undefined)
})

describe('handleCommentList', () => {
  it('missing task_id → InvalidParams', async () => {
    await expect(handleCommentList(makeCtx(), {})).rejects.toMatchObject({ code: 'InvalidParams' })
  })

  it('task not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(handleCommentList(makeCtx(), { task_id: 'x' })).rejects.toMatchObject({
      code: 'TaskNotFound',
    })
  })

  it('returns comments', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    vi.mocked(listCommentEventsForWire).mockResolvedValue([makeComment()])
    const r = await handleCommentList(makeCtx(), { task_id: 'repo1_1' })
    expect(r).toHaveLength(1)
    expect((r as any[])[0].id).toBe(1)
  })

  it('passes after_id to listCommentEvents when provided', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    vi.mocked(listCommentEventsForWire).mockResolvedValue([makeComment({ id: 5 })])

    const r = await handleCommentList(makeCtx(), { task_id: 'repo1_1', after_id: 3 })

    // 验证 after_id 被正确传递给 wire projection
    expect(listCommentEventsForWire).toHaveBeenCalledWith(expect.anything(), 'repo1_1', 3)
    expect(r).toHaveLength(1)
    expect((r as any[])[0].id).toBe(5)
  })

  it('does not pass after_id when not provided (backward compatible)', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    vi.mocked(listCommentEventsForWire).mockResolvedValue([makeComment()])

    await handleCommentList(makeCtx(), { task_id: 'repo1_1' })

    // 不传 after_id 时，第三个参数应为 undefined
    expect(listCommentEventsForWire).toHaveBeenCalledWith(expect.anything(), 'repo1_1', undefined)
  })

  it('accepts after_id: 0 (initial polling value)', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    vi.mocked(listCommentEventsForWire).mockResolvedValue([makeComment()])

    await handleCommentList(makeCtx(), { task_id: 'repo1_1', after_id: 0 })

    expect(listCommentEventsForWire).toHaveBeenCalledWith(expect.anything(), 'repo1_1', 0)
  })
})

describe('handleCommentCreate', () => {
  it('returns without waiting for session startup for an ordinary comment', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      status: 'open',
      agent_ids: ['agent-a'],
      paused_agent_ids: [],
    } as any)
    let releaseSessionSync!: () => void
    const sessionSync = new Promise<void>((resolve) => {
      releaseSessionSync = resolve
    })
    sessionCoordinator.onTaskEventsCommitted.mockReturnValueOnce(sessionSync)

    const request = handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_type: 'human',
      content: 'Hello',
    })
    const outcome = await Promise.race([
      request.then(() => 'resolved'),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 10)),
    ])
    releaseSessionSync()

    expect(outcome).toBe('resolved')
    await request
  })

  it('returns without waiting for session startup when the comment also assigns an agent', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      status: 'open',
      agent_ids: [],
      paused_agent_ids: [],
    } as any)
    let releaseSessionSync!: () => void
    sessionCoordinator.onTaskEventsCommitted.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        releaseSessionSync = resolve
      }),
    )

    const request = handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_type: 'human',
      content: '[@agent-a](mention://agent/agent-a) please check',
    })
    const outcome = await Promise.race([
      request.then(() => 'resolved'),
      new Promise<'pending'>((resolve) => setTimeout(() => resolve('pending'), 10)),
    ])
    releaseSessionSync()

    expect(outcome).toBe('resolved')
    await request
  })

  it('logs a background session coordination failure without rejecting the comment response', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      status: 'open',
      agent_ids: ['agent-a'],
      paused_agent_ids: [],
    } as any)
    sessionCoordinator.onTaskEventsCommitted.mockRejectedValueOnce(new Error('startup failed'))
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    await expect(
      handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: 'Hello',
      }),
    ).resolves.toMatchObject({ task_id: 'repo1_1', content: 'Hello' })

    expect(consoleError).toHaveBeenCalledWith(
      '[comment] Failed to coordinate committed events (task_ids=repo1_1, event_types=comment):',
      expect.any(Error),
    )
    expect(writeSystemComment).not.toHaveBeenCalled()
    consoleError.mockRestore()
  })

  it('does not broadcast or reconcile when the member event transaction fails', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      agent_ids: [],
      paused_agent_ids: [],
    } as any)
    vi.mocked(handleTaskEventSync)
      .mockImplementationOnce((event: any) => ({ ...event, id: 1 }))
      .mockImplementationOnce(() => {
        throw new Error('simulated agents_updated insert failure')
      })

    await expect(
      handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[@agent-a](mention://agent/agent-a)',
      }),
    ).rejects.toThrow('simulated agents_updated insert failure')

    expect(broadcastTaskEvent).not.toHaveBeenCalled()
  })

  it.each([
    'mention://agent/agent-a?role=executor',
    'mention://agent/agent-a?role=',
    'mention://task/repo1_2?source=sheet',
    'mention://credential/db?scope=read',
    'mention://repo/repo2?branch=main',
  ])('rejects mention URL "%s" with query before writing any event', async (url) => {
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      status: 'open',
      agent_ids: ['agent-a'],
      paused_agent_ids: [],
      executor_agent_id: 'agent-a',
      reviewer_agent_id: 'agent-a',
    } as any)

    await expect(
      handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: `[@mention](${url})`,
      }),
    ).rejects.toMatchObject({ code: 'MentionQueryNotSupported' })

    expect(getAgent).not.toHaveBeenCalled()
    expect(handleTaskEvent).not.toHaveBeenCalled()
    expect(handleTaskEventSync).not.toHaveBeenCalled()
    expect(broadcastTaskEvent).not.toHaveBeenCalled()
  })

  it('stores closed-task mentions without assigning or resuming agents', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      status: 'closed',
      agent_ids: [],
      paused_agent_ids: ['agent-paused'],
      executor_agent_id: 'agent-a',
      reviewer_agent_id: 'agent-a',
    } as any)

    const result = await handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_type: 'human',
      content:
        '[@agent-new](mention://agent/agent-new) [@agent-paused](mention://agent/agent-paused)',
    })

    expect(result).toMatchObject({
      task_id: 'repo1_1',
      content:
        '[@agent-new](mention://agent/agent-new) [@agent-paused](mention://agent/agent-paused)',
    })
    expect(handleTaskEvent).toHaveBeenCalledTimes(1)
    expect(handleTaskEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'comment' }))
    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    expect(broadcastTaskEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'comment' }))
    expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
  })

  it('task not found → TaskNotFound', async () => {
    vi.mocked(getTask).mockReturnValue(undefined)
    await expect(
      handleCommentCreate(makeCtx(), {
        task_id: 'x',
        author_type: 'human',
        content: 'Hello',
      }),
    ).rejects.toMatchObject({ code: 'TaskNotFound' })
  })

  it('success returns comment', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    const r = await handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_type: 'human',
      content: 'Test',
    })
    expect((r as any).id).toBe(1)
    expect((r as any).content).toBe('Test')
  })

  it('creates agent comment with author_id', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    const r = await handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_id: 'agent1',
      author_type: 'agent',
      author_task_id: 'test-task-1',
      content: 'Agent comment',
    })
    expect((r as any).author_id).toBe('agent1')
    expect((r as any).author_type).toBe('agent')
  })

  it('delivers an external mention without assigning or starting that agent', async () => {
    vi.mocked(getAgent).mockImplementation((_db, id: string) => ({
      id,
      display_name: id,
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: id === 'external-reviewer' ? 'external' : null,
      message_delivery_script:
        id === 'external-reviewer' ? 'await fetch("https://example.com")' : null,
      order: null,
      created_at: 0,
      updated_at: 0,
    }))
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      title: 'Task title',
      status: 'open',
      agent_ids: [],
      paused_agent_ids: [],
    } as any)

    await handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_id: 'agent-a',
      author_type: 'agent',
      author_task_id: 'repo1_1',
      content: '[@external](mention://agent/external-reviewer) raw content',
    })

    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    expect(handleTaskEventSync).toHaveBeenCalledWith(expect.objectContaining({ type: 'comment' }))
    expect(deliverMessageToExternalAgents).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 1,
        content: '[@external](mention://agent/external-reviewer) raw content',
        task_id: 'repo1_1',
        author_id: 'agent-a',
      }),
      expect.objectContaining({ id: 'repo1_1', title: 'Task title', repo_id: 'repo1' }),
      [expect.objectContaining({ id: 'external-reviewer' })],
      'comment',
    )
  })

  it('never assigns an external Agent even if its stored script is missing', async () => {
    vi.mocked(getAgent).mockImplementation((_db, id: string) => ({
      id,
      display_name: id,
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: null,
      order: null,
      created_at: 0,
      updated_at: 0,
    }))
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      title: 'Task title',
      status: 'open',
      agent_ids: [],
      paused_agent_ids: [],
    } as any)

    await handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_type: 'human',
      content: '[@external](mention://agent/external-reviewer) hello',
    })

    expect(handleTaskEventSync).toHaveBeenCalledTimes(1)
    expect(runMessageDeliveryScript).not.toHaveBeenCalled()
  })

  it('queues external delivery after committing the comment', async () => {
    vi.mocked(getAgent).mockImplementation((_db, id: string) => ({
      id,
      display_name: id,
      provider_id: '',
      builtin_model: '',
      description: '',
      runtime_type: '',
      message_delivery_mode: 'external',
      message_delivery_script: `throw new Error('failed')`,
      order: null,
      created_at: 0,
      updated_at: 0,
    }))
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      title: 'Task title',
      status: 'open',
      agent_ids: [],
      paused_agent_ids: [],
    } as any)
    await handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_id: 'agent-a',
      author_type: 'agent',
      author_task_id: 'repo1_1',
      content: '[@external](mention://agent/external-reviewer) hello',
    })

    expect(deliverMessageToExternalAgents).toHaveBeenCalledOnce()
    expect(handleTaskEventSync).toHaveBeenCalledBefore(vi.mocked(deliverMessageToExternalAgents))
  })

  describe('auto-extracted mentioned_agent_ids', () => {
    it('extracts agent mentions from content', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)

      const ctx = makeCtx()
      await handleCommentCreate(ctx, {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[@agent-a](mention://agent/agent-a) please check',
      })

      // Should create agents_updated event with agent-a in add
      expect(handleTaskEvent).toHaveBeenCalledTimes(2)
      const agentsEvent = vi.mocked(handleTaskEvent).mock.calls[1][0]
      expect(agentsEvent.type).toBe('agents_updated')
      expect((agentsEvent as any).changes[0]).toEqual({
        action: 'assign_agent',
        agent_id: 'agent-a',
      })

      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
    })

    it('does not assign already assigned agents', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: ['agent-a'],
        paused_agent_ids: [],
      } as any)
      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[@agent-a](mention://agent/agent-a) please check',
      })
      // Should only create comment event, not agents_updated
      expect(handleTaskEvent).toHaveBeenCalledTimes(1)
      const commentEvent = vi.mocked(handleTaskEvent).mock.calls[0][0]
      expect(commentEvent.type).toBe('comment')
      // Should not start agent sessions
    })

    it('handles multiple agents with partial assignment', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: ['agent-a'],
        paused_agent_ids: [],
      } as any)

      const ctx = makeCtx()
      await handleCommentCreate(ctx, {
        task_id: 'repo1_1',
        author_type: 'human',
        content:
          '[@agent-a](mention://agent/agent-a) [@agent2](mention://agent/agent2) please check',
      })

      // Should create agents_updated event only for agent2
      expect(handleTaskEvent).toHaveBeenCalledTimes(2)
      const agentsEvent = vi.mocked(handleTaskEvent).mock.calls[1][0]
      expect(agentsEvent.type).toBe('agents_updated')
      expect((agentsEvent as any).changes[0]).toEqual({
        action: 'assign_agent',
        agent_id: 'agent2',
      })

      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
    })

    it('Boss @ paused agent with abandoned-only sessions → creates new session', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: ['other-agent'],
        paused_agent_ids: ['agent-a'],
      } as any)

      const ctx = makeCtx()
      await handleCommentCreate(ctx, {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[@agent-a](mention://agent/agent-a) wake up',
      })

      // Should create agents_updated with agent-a in added (wake from paused)
      expect(handleTaskEvent).toHaveBeenCalledTimes(2)
      const agentsEvent = vi.mocked(handleTaskEvent).mock.calls[1][0]
      expect(agentsEvent.type).toBe('agents_updated')
      expect((agentsEvent as any).changes[0]).toEqual({
        action: 'resume_agent',
        agent_id: 'agent-a',
        from_status: 'paused',
        to_status: 'active',
      })

      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
    })

    it('no mentions in content → no agents_updated event', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)
      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: 'Hello, no mentions here',
      })
      // Should only create comment event
      expect(handleTaskEvent).toHaveBeenCalledTimes(1)
      const commentEvent = vi.mocked(handleTaskEvent).mock.calls[0][0]
      expect(commentEvent.type).toBe('comment')
    })

    it('ignores non-mention links', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)
      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[Google](https://google.com) no agent mentions',
      })
      // Should only create comment event
      expect(handleTaskEvent).toHaveBeenCalledTimes(1)
    })

    it('excludes @boss from agent assignment', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)
      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'agent',
        author_task_id: 'test-task-1',
        content: '[@boss](mention://agent/boss) please review',
      })
      // Should only create comment event, not agents_updated (boss excluded)
      expect(handleTaskEvent).toHaveBeenCalledTimes(1)
      const commentEvent = vi.mocked(handleTaskEvent).mock.calls[0][0]
      expect(commentEvent.type).toBe('comment')
    })

    it('excludes @boss but still assigns other agents', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)
      const ctx = makeCtx()
      await handleCommentCreate(ctx, {
        task_id: 'repo1_1',
        author_type: 'agent',
        author_task_id: 'test-task-1',
        content: '[@boss](mention://agent/boss) [@agent-a](mention://agent/agent-a) please check',
      })
      // Should create agents_updated event only for agent-a (boss excluded)
      expect(handleTaskEvent).toHaveBeenCalledTimes(2)
      const agentsEvent = vi.mocked(handleTaskEvent).mock.calls[1][0]
      expect(agentsEvent.type).toBe('agents_updated')
      expect((agentsEvent as any).changes[0]).toEqual({
        action: 'assign_agent',
        agent_id: 'agent-a',
      })
      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
    })

    it('ignores non-existent agent with warning log', async () => {
      // Mock getAgent: agent-ghost is non-existent
      vi.mocked(getAgent).mockImplementation((_db, id: string) => {
        if (id === 'agent-ghost') return undefined as any
        return {
          id,
          display_name: id,
          provider_id: '',
          description: '',
          runtime_type: 'claude',
          order: null,
          created_at: 0,
          updated_at: 0,
        } as any
      })
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)

      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[@agent-ghost](mention://agent/agent-ghost) help me',
      })

      // Should log warning about non-existent agent
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('忽略不存在的 Agent: "agent-ghost"'),
      )
      // Should only create comment event, not agents_updated
      expect(handleTaskEvent).toHaveBeenCalledTimes(1)
      const commentEvent = vi.mocked(handleTaskEvent).mock.calls[0][0]
      expect(commentEvent.type).toBe('comment')

      warnSpy.mockRestore()
    })

    it('filters non-existent but still assigns existent agents', async () => {
      // Mock getAgent: only agent-real exists, agent-ghost does not
      vi.mocked(getAgent).mockImplementation((_db, id: string) => {
        if (id === 'agent-ghost') return undefined as any
        return {
          id,
          display_name: id,
          provider_id: '',
          description: '',
          runtime_type: 'claude',
          order: null,
          created_at: 0,
          updated_at: 0,
        } as any
      })

      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)

      const ctx = makeCtx()
      await handleCommentCreate(ctx, {
        task_id: 'repo1_1',
        author_type: 'human',
        content:
          '[@agent-ghost](mention://agent/agent-ghost) [@agent-real](mention://agent/agent-real) help me',
      })

      // Should assign only agent-real
      expect(handleTaskEvent).toHaveBeenCalledTimes(2)
      const agentsEvent = vi.mocked(handleTaskEvent).mock.calls[1][0]
      expect(agentsEvent.type).toBe('agents_updated')
      expect((agentsEvent as any).changes[0]).toEqual({
        action: 'assign_agent',
        agent_id: 'agent-real',
      })
      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
    })
  })

  describe('Boss rules: pause/resume via @mention', () => {
    beforeEach(() => {
      vi.mocked(listSessions).mockReturnValue([])
    })

    it('Boss @ paused agent → wakes up (agents_updated added + reopen)', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: ['agent-a'],
        paused_agent_ids: ['agent-paused'],
      } as any)
      vi.mocked(listSessions).mockReturnValue([
        { id: 's-paused', task_id: 'repo1_1', agent_id: 'agent-paused', ended_at: 1 } as any,
      ])

      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[@agent-paused](mention://agent/agent-paused) come back',
      })

      // Should emit agents_updated with added (resume)
      expect(handleTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agents_updated',
          changes: [
            {
              action: 'resume_agent',
              agent_id: 'agent-paused',
              from_status: 'paused',
              to_status: 'active',
            },
          ],
        }),
      )
      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalledTimes(1)
    })

    it('Agent @ paused agent → does NOT wake (paused is protected)', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: ['agent-a'],
        paused_agent_ids: ['agent-paused'],
      } as any)

      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_id: 'agent-a',
        author_type: 'agent',
        author_task_id: 'test-task-1',
        content: '[@agent-paused](mention://agent/agent-paused) what do you think?',
      })

      // Should only create comment event, nothing else
      expect(handleTaskEvent).toHaveBeenCalledTimes(1)
      const callTypes = vi.mocked(handleTaskEvent).mock.calls.map((c) => (c[0] as any).type)
      expect(callTypes).toEqual(['comment'])
    })

    it('Agent @ new agent → assigns (new agent can be added by anyone)', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: ['agent-a'],
        paused_agent_ids: [],
      } as any)

      const ctx = makeCtx()
      await handleCommentCreate(ctx, {
        task_id: 'repo1_1',
        author_id: 'agent-a',
        author_type: 'agent',
        author_task_id: 'test-task-1',
        content: '[@agent-new](mention://agent/agent-new) help me',
      })

      // Should assign new agent
      expect(handleTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agents_updated',
          changes: expect.arrayContaining([{ action: 'assign_agent', agent_id: 'agent-new' }]),
        }),
      )
      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalled()
    })

    it('Boss @ new agent → assigns (same as existing behavior)', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        agent_ids: [],
        paused_agent_ids: [],
      } as any)

      const ctx = makeCtx()
      await handleCommentCreate(ctx, {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '[@agent-new](mention://agent/agent-new) take this',
      })

      expect(handleTaskEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'agents_updated',
          changes: expect.arrayContaining([{ action: 'assign_agent', agent_id: 'agent-new' }]),
        }),
      )
      expect(sessionCoordinator.onTaskEventsCommitted).toHaveBeenCalled()
    })
  })

  describe('workflow_action', () => {
    it('creates one workflow event and returns the transition', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: 'developing',
        privileged_mode: false,
        agent_ids: ['exec', 'review'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'review',
      } as any)

      const result = await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_id: 'exec',
        author_type: 'agent',
        author_task_id: 'repo1_1',
        content: '成果与验证',
        workflow_action: 'request-review',
      })

      expect(handleTaskEventSync).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'workflow_action',
          workflow_action: 'request-review',
          old_stage: 'developing',
          new_stage: 'reviewing',
          content: '成果与验证',
        }),
        expect.anything(),
      )
      expect(result).toMatchObject({
        workflow_action: 'request-review',
        old_stage: 'developing',
        new_stage: 'reviewing',
      })
    })

    it.each([
      ['enter-privileged', false],
      ['exit-privileged', true],
    ] as const)('Boss can run %s without changing Workflow stage', async (action, privileged) => {
      const task = {
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: 'developing',
        privileged_mode: privileged,
        agent_ids: ['exec'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'exec',
      }
      vi.mocked(getTask).mockReturnValue(task as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_type: 'human',
          content: action === 'enter-privileged' ? '处理特殊 Git 状态' : '特殊操作已完成',
          workflow_action: action,
        }),
      ).resolves.toMatchObject({
        workflow_action: action,
        old_stage: 'developing',
        new_stage: 'developing',
      })
      expect(handleTaskEventSync).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'workflow_action',
          workflow_action: action,
          old_stage: 'developing',
          new_stage: 'developing',
        }),
        expect.anything(),
      )
    })

    it('rejects an Agent attempting to forge enter-privileged', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: 'developing',
        privileged_mode: false,
        agent_ids: ['exec'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'exec',
      } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_id: 'exec',
          author_type: 'agent',
          author_task_id: 'repo1_1',
          content: '尝试开启',
          workflow_action: 'enter-privileged',
        }),
      ).rejects.toMatchObject({ code: 'WorkflowPermissionDenied' })
      expect(handleTaskEventSync).not.toHaveBeenCalled()
    })

    it.each([
      ['enter-privileged', true],
      ['exit-privileged', false],
    ] as const)('rejects redundant %s', async (action, privileged) => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: 'developing',
        privileged_mode: privileged,
        agent_ids: ['exec'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'exec',
      } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_type: 'human',
          content: '重复操作',
          workflow_action: action,
        }),
      ).rejects.toMatchObject({ code: 'WorkflowInvalidTransition' })
      expect(handleTaskEventSync).not.toHaveBeenCalled()
    })

    it.each([
      ['completed workflow', { status: 'open', workflow_stage: 'done' }],
      ['closed task', { status: 'closed', workflow_stage: 'developing' }],
    ] as const)('rejects enter-privileged for a %s', async (_name, state) => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: state.status,
        is_recurring: false,
        workflow_stage: state.workflow_stage,
        privileged_mode: false,
        agent_ids: ['exec'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'exec',
      } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_type: 'human',
          content: '尝试开启',
          workflow_action: 'enter-privileged',
        }),
      ).rejects.toMatchObject({ code: 'WorkflowInvalidTransition' })
      expect(handleTaskEventSync).not.toHaveBeenCalled()
    })

    it.each([
      ['approve-proposal', 'proposed', false],
      ['accept', 'acceptance', false],
      ['enter-privileged', 'developing', false],
      ['exit-privileged', 'developing', true],
    ] as const)('persists an empty Boss %s action without inventing comment text', async (action, stage, privilegedMode) => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: stage,
        privileged_mode: privilegedMode,
        agent_ids: ['exec'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'exec',
      } as any)

      await handleCommentCreate(makeCtx(), {
        task_id: 'repo1_1',
        author_type: 'human',
        content: '',
        workflow_action: action,
      })

      expect(handleTaskEventSync).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'workflow_action', content: '', workflow_action: action }),
        expect.anything(),
      )
    })

    it.each([
      ['agent confirmation', 'agent', 'approve-proposal', '', 'proposed'],
      ['Boss rollback', 'human', 'request-revision', '', 'proposed'],
      ['Boss whitespace confirmation', 'human', 'approve-proposal', '   ', 'proposed'],
    ] as const)('rejects empty workflow content for %s', async (_name, authorType, action, content, stage) => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: stage,
        privileged_mode: false,
        agent_ids: ['exec'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'exec',
      } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_type: authorType,
          ...(authorType === 'agent' ? { author_id: 'exec', author_task_id: 'repo1_1' } : {}),
          content,
          workflow_action: action,
        }),
      ).rejects.toMatchObject({ code: 'WorkflowContentRequired' })
      expect(handleTaskEventSync).not.toHaveBeenCalled()
    })

    it('allows Boss to end without comment content', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: null,
        privileged_mode: false,
        agent_ids: ['exec', 'review'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'review',
      } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_type: 'human',
          content: '',
          workflow_action: 'end',
        }),
      ).resolves.toMatchObject({
        workflow_action: 'end',
        old_stage: 'discussing',
        new_stage: 'done',
      })
      expect(handleTaskEventSync).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'workflow_action',
          workflow_action: 'end',
          content: '',
          old_stage: 'discussing',
          new_stage: 'done',
        }),
        expect.anything(),
      )
    })

    it('allows the privileged executor to end with a comment', async () => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: 'reviewing',
        privileged_mode: true,
        agent_ids: ['exec', 'review'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'review',
      } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_id: 'exec',
          author_type: 'agent',
          author_task_id: 'repo1_1',
          content: '需求已不再需要，结束任务',
          workflow_action: 'end',
        }),
      ).resolves.toMatchObject({ old_stage: 'reviewing', new_stage: 'done' })
    })

    it.each([
      ['ordinary executor', false, '需求已不再需要'],
      ['privileged executor without comment', true, ''],
    ] as const)('rejects end from %s', async (_name, privilegedMode, content) => {
      vi.mocked(getTask).mockReturnValue({
        id: 'repo1_1',
        repo_id: 'repo1',
        status: 'open',
        is_recurring: false,
        workflow_stage: 'developing',
        privileged_mode: privilegedMode,
        agent_ids: ['exec', 'review'],
        paused_agent_ids: [],
        executor_agent_id: 'exec',
        reviewer_agent_id: 'review',
      } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_id: 'exec',
          author_type: 'agent',
          author_task_id: 'repo1_1',
          content,
          workflow_action: 'end',
        }),
      ).rejects.toMatchObject({
        code: privilegedMode ? 'WorkflowContentRequired' : 'WorkflowPermissionDenied',
      })
      expect(handleTaskEventSync).not.toHaveBeenCalled()
    })

    it('revalidates the source stage inside the write transaction', async () => {
      vi.mocked(getTask)
        .mockReturnValueOnce({
          id: 'repo1_1',
          repo_id: 'repo1',
          is_recurring: false,
          workflow_stage: 'developing',
          agent_ids: ['exec'],
          paused_agent_ids: [],
          executor_agent_id: 'exec',
          reviewer_agent_id: 'exec',
        } as any)
        .mockReturnValueOnce({
          id: 'repo1_1',
          repo_id: 'repo1',
          is_recurring: false,
          workflow_stage: 'reviewing',
          agent_ids: ['exec'],
          paused_agent_ids: [],
          executor_agent_id: 'exec',
          reviewer_agent_id: 'exec',
        } as any)

      await expect(
        handleCommentCreate(makeCtx(), {
          task_id: 'repo1_1',
          author_id: 'exec',
          author_type: 'agent',
          author_task_id: 'repo1_1',
          content: '重复提交成果',
          workflow_action: 'request-review',
        }),
      ).rejects.toMatchObject({ code: 'WorkflowInvalidTransition' })
      expect(handleTaskEventSync).not.toHaveBeenCalled()
    })
  })
})
