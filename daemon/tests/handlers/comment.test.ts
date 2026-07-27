/**
 * handlers/comment.ts 单元测试 — list/create
 *
 * 新设计：mentioned_agent_ids 由后端从 content 中自动提取（mention:// 协议链接）。
 * 任务引用也由后端自动提取并创建 tasks_linked 事件。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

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
  }
})

vi.mock('../../src/services/task-storage-capacity.js', () => ({
  assertTaskStorageCanCreate: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/handlers/broadcast.js', () => ({
  broadcastTaskEvent: vi.fn(),
}))

vi.mock('../../src/handlers/task-event-dualwrite.js', () => ({
  pushEventToActiveSessions: vi.fn(),
}))

vi.mock('../../src/services/session-service.js', () => ({
  ensureAgentSessionsStarted: vi.fn().mockResolvedValue(undefined),
}))

vi.mock('../../src/services/session-lifecycle.js', () => ({
  ensureSessionOpen: vi.fn().mockResolvedValue(undefined),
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

vi.mock('../../src/db/stages.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/db/stages.js')>()
  return { ...actual, getStage: vi.fn() }
})

import { getAgent } from '../../src/db/agents'
import { listSessions } from '../../src/db/sessions'
import { getStage } from '../../src/db/stages'
import { getTask } from '../../src/db/tasks'
import { broadcastTaskEvent } from '../../src/handlers/broadcast'
import { handleCommentCreate, handleCommentList } from '../../src/handlers/comment'
import {
  handleTaskEvent,
  handleTaskEventSync,
  listCommentEvents,
} from '../../src/handlers/task-event'
import type { HandlerCtx } from '../../src/rpc'
import { ensureSessionOpen } from '../../src/services/session-lifecycle'
import { ensureAgentSessionsStarted } from '../../src/services/session-service'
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
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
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
    vi.mocked(listCommentEvents).mockReturnValue([makeComment()])
    const r = await handleCommentList(makeCtx(), { task_id: 'repo1_1' })
    expect(r).toHaveLength(1)
    expect((r as any[])[0].id).toBe(1)
  })

  it('passes after_id to listCommentEvents when provided', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    vi.mocked(listCommentEvents).mockReturnValue([makeComment({ id: 5 })])

    const r = await handleCommentList(makeCtx(), { task_id: 'repo1_1', after_id: 3 })

    // 验证 after_id 被正确传递给 listCommentEvents
    expect(listCommentEvents).toHaveBeenCalledWith(expect.anything(), 'repo1_1', 3)
    expect(r).toHaveLength(1)
    expect((r as any[])[0].id).toBe(5)
  })

  it('does not pass after_id when not provided (backward compatible)', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    vi.mocked(listCommentEvents).mockReturnValue([makeComment()])

    await handleCommentList(makeCtx(), { task_id: 'repo1_1' })

    // 不传 after_id 时，第三个参数应为 undefined
    expect(listCommentEvents).toHaveBeenCalledWith(expect.anything(), 'repo1_1', undefined)
  })

  it('accepts after_id: 0 (initial polling value)', async () => {
    vi.mocked(getTask).mockReturnValue({ id: 'repo1_1', repo_id: 'repo1' } as any)
    vi.mocked(listCommentEvents).mockReturnValue([makeComment()])

    await handleCommentList(makeCtx(), { task_id: 'repo1_1', after_id: 0 })

    expect(listCommentEvents).toHaveBeenCalledWith(expect.anything(), 'repo1_1', 0)
  })
})

describe('handleCommentCreate', () => {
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
    expect(ensureAgentSessionsStarted).not.toHaveBeenCalled()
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
    expect(ensureAgentSessionsStarted).not.toHaveBeenCalled()
  })

  it('stores closed-task mentions without assigning, resuming, or waking agents', async () => {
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
    expect(handleTaskEventSync).not.toHaveBeenCalled()
    expect(broadcastTaskEvent).not.toHaveBeenCalled()
    expect(ensureAgentSessionsStarted).not.toHaveBeenCalled()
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

  it('returns stage transition metadata when switching stage', async () => {
    vi.mocked(getTask).mockReturnValue({
      id: 'repo1_1',
      repo_id: 'repo1',
      stage: 'discussing',
      agent_ids: [],
      paused_agent_ids: [],
    } as any)
    vi.mocked(getStage).mockReturnValue({
      id: 'developing',
      boss_only: false,
      mentioned_agent_ids: [],
      auto_comment: null,
    } as any)

    const result = await handleCommentCreate(makeCtx(), {
      task_id: 'repo1_1',
      author_id: 'agent1',
      author_type: 'agent',
      author_task_id: 'test-task-1',
      content: 'Stage update',
      stage: 'developing',
    })

    expect(result).toMatchObject({ old_stage: 'discussing', new_stage: 'developing' })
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

      // Should call ensureAgentSessionsStarted
      expect(ensureAgentSessionsStarted).toHaveBeenCalledWith(
        ctx.registry,
        expect.anything(),
        'repo1_1',
        ['agent-a'],
        { onPrepareErrors: expect.any(Function) },
      )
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
      expect(ensureAgentSessionsStarted).not.toHaveBeenCalled()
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

      // Should start agent2
      expect(ensureAgentSessionsStarted).toHaveBeenCalledWith(
        ctx.registry,
        expect.anything(),
        'repo1_1',
        expect.arrayContaining(['agent2']),
        { onPrepareErrors: expect.any(Function) },
      )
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

      // listSessions returns [] → closedSessions is empty → fallback to ensureAgentSessionsStarted
      expect(ensureAgentSessionsStarted).toHaveBeenCalledWith(
        ctx.registry,
        expect.anything(),
        'repo1_1',
        expect.arrayContaining(['agent-a']),
        { onPrepareErrors: expect.any(Function) },
      )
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
      expect(ensureAgentSessionsStarted).not.toHaveBeenCalled()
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
      expect(ensureAgentSessionsStarted).toHaveBeenCalledWith(
        ctx.registry,
        expect.anything(),
        'repo1_1',
        ['agent-a'],
        { onPrepareErrors: expect.any(Function) },
      )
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
      expect(ensureAgentSessionsStarted).not.toHaveBeenCalled()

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
      expect(ensureAgentSessionsStarted).toHaveBeenCalledWith(
        ctx.registry,
        expect.anything(),
        'repo1_1',
        ['agent-real'],
        { onPrepareErrors: expect.any(Function) },
      )
    })
  })

  describe('Boss rules: pause/resume via @mention', () => {
    beforeEach(() => {
      vi.mocked(listSessions).mockReturnValue([])
      vi.mocked(ensureSessionOpen).mockClear()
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
      // Session reconciliation receives the resumed member; its concrete reopen is covered by
      // session-service tests and stays after the transaction commit.
      expect(ensureAgentSessionsStarted).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'repo1_1',
        expect.arrayContaining(['agent-paused']),
        { onPrepareErrors: expect.any(Function) },
      )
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
      expect(ensureSessionOpen).not.toHaveBeenCalled()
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
      expect(ensureAgentSessionsStarted).toHaveBeenCalled()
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
      expect(ensureAgentSessionsStarted).toHaveBeenCalled()
    })
  })
})
