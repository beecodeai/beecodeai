import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const addComment = vi.fn()
const removeOptimisticComment = vi.fn()
const assignTaskRole = vi.fn()
const pauseTaskAgent = vi.fn()
const resumeTaskAgent = vi.fn()
const loadTask = vi.fn()
const fetchSessions = vi.fn()
const updateAutoFollowUp = vi.fn()
const setPinned = vi.fn()

vi.mock('react-router', () => ({
  useNavigate: () => vi.fn(),
}))

vi.mock('@/services/task-store', () => ({
  useTaskStore: () => ({
    addComment,
    removeOptimisticComment,
    closeTask: vi.fn(),
    reopenTask: vi.fn(),
    updateAgents: vi.fn(),
    assignTaskRole,
    pauseTaskAgent,
    resumeTaskAgent,
    loadTask,
    triggerTask: vi.fn(),
    updateAutoFollowUp,
    setPinned,
  }),
}))

vi.mock('@/services/session-store', () => ({
  useSessionStore: () => ({ fetchSessions }),
}))

import { useTaskDetailActions } from '@/pages/tasks/use-task-detail-actions'

const mentionContent = '请处理 [@worker](mention://agent/worker)'

describe('useTaskDetailActions comment payloads', () => {
  beforeEach(() => {
    addComment.mockReset().mockResolvedValue({ ok: true })
    removeOptimisticComment.mockReset()
    assignTaskRole.mockReset()
    pauseTaskAgent.mockReset()
    resumeTaskAgent.mockReset()
    loadTask.mockReset().mockResolvedValue(undefined)
    fetchSessions.mockReset().mockResolvedValue(undefined)
    updateAutoFollowUp.mockReset().mockResolvedValue(undefined)
    setPinned.mockReset().mockResolvedValue(undefined)
  })

  it('sends mention markdown unchanged without the retired mentioned_agentIds field', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() => result.current.handleSend(mentionContent))

    expect(addComment).toHaveBeenCalledWith({
      taskId: 1,
      content: mentionContent,
    })
  })

  it('sends a normal comment unchanged', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() => result.current.handleSend('普通评论'))

    expect(addComment).toHaveBeenCalledWith({
      taskId: 1,
      content: '普通评论',
    })
  })

  it('sends an empty Boss confirmation Workflow action', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() => result.current.handleSend('', 'approve-proposal'))

    expect(addComment).toHaveBeenCalledWith({
      taskId: 1,
      content: '',
      workflowAction: 'approve-proposal',
    })
  })

  it('sends a Workflow action with the comment', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() => result.current.handleSend(mentionContent, 'request-review'))

    expect(addComment).toHaveBeenCalledWith({
      taskId: 1,
      content: mentionContent,
      workflowAction: 'request-review',
    })
  })

  it('retries mention markdown without the retired mentioned_agentIds field', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() =>
      result.current.handleRetry({ content: mentionContent, optimisticKey: 'optimistic-1' }),
    )

    expect(removeOptimisticComment).toHaveBeenCalledWith('optimistic-1')
    expect(addComment).toHaveBeenCalledWith({
      taskId: 1,
      content: mentionContent,
    })
  })

  it('updates auto follow-up through the Boss task action', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() => result.current.handleAutoFollowUpChange(true))

    expect(updateAutoFollowUp).toHaveBeenCalledWith(1, true)
  })

  it('updates pinning through the Task action', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() => result.current.handlePinnedChange(true))

    expect(setPinned).toHaveBeenCalledWith(1, true)
  })

  it.each([
    ['handleAssignTaskRole', assignTaskRole, [2, 'executor']],
    ['handlePauseTaskAgent', pauseTaskAgent, [2]],
    ['handleResumeTaskAgent', resumeTaskAgent, [2]],
  ] as const)('%s 失败时刷新最新 Task', async (handlerName, mutation, args) => {
    mutation.mockRejectedValueOnce(new Error('mutation failed'))
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(async () => {
      const handler = result.current[handlerName] as (...handlerArgs: string[]) => Promise<void>
      await handler(...args)
    })

    expect(loadTask).toHaveBeenCalledWith(1)
  })

  it.each([
    ['handlePauseTaskAgent', pauseTaskAgent],
    ['handleResumeTaskAgent', resumeTaskAgent],
  ] as const)('%s 不等待 session 刷新才结束 Sheet loading', async (handlerName, mutation) => {
    let resolveSessions: () => void = () => undefined
    mutation.mockResolvedValueOnce(undefined)
    fetchSessions.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        resolveSessions = resolve
      }),
    )
    const { result } = renderHook(() => useTaskDetailActions(1))

    let settled = false
    const pending = (result.current[handlerName] as (agentId: string) => Promise<void>)('agent-a')
    void pending.then(() => {
      settled = true
    })

    await act(async () => {
      await mutation.mock.results[0]?.value
      await Promise.resolve()
    })

    expect(fetchSessions).toHaveBeenCalledWith(1)
    expect(settled).toBe(true)

    resolveSessions()
    await act(async () => pending)
  })
})
