import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TaskAgentChange } from '@/lib/sdk/modules/task.js'

const addComment = vi.fn()
const removeOptimisticComment = vi.fn()
const loadTask = vi.fn()
const fetchSessions = vi.fn()
const updateAutoFollowUp = vi.fn()
const closeTask = vi.fn()

const { mockNavigate, mockToastInfo } = vi.hoisted(() => ({
  mockNavigate: vi.fn(),
  mockToastInfo: vi.fn(),
}))

vi.mock('react-router', () => ({
  useNavigate: () => mockNavigate,
}))

vi.mock('sonner', () => ({ toast: { info: mockToastInfo, error: vi.fn(), success: vi.fn() } }))

vi.mock('@/services/task-store', () => ({
  useTaskStore: () => ({
    addComment,
    removeOptimisticComment,
    closeTask,
    reopenTask: vi.fn(),
    loadTask,
    triggerTask: vi.fn(),
    updateAutoFollowUp,
  }),
}))

vi.mock('@/services/session-store', () => ({
  useSessionStore: () => ({ fetchSessions }),
}))

import { useUserCardStore } from '@/components/user-card/user-card-store'
import { useTaskDetailActions } from '@/pages/tasks/use-task-detail-actions'

const mentionContent = '请处理 [@worker](mention://agent/worker)'
const changes: TaskAgentChange[] = [
  { action: 'pause_agent', agentId: 2 },
  { action: 'assign_role', role: 'executor', toAgentId: 3 },
]

describe('useTaskDetailActions comment payloads', () => {
  beforeEach(() => {
    mockNavigate.mockReset()
    mockToastInfo.mockReset()
    addComment.mockReset().mockResolvedValue({ ok: true })
    removeOptimisticComment.mockReset()
    loadTask.mockReset().mockResolvedValue(undefined)
    fetchSessions.mockReset().mockResolvedValue(undefined)
    updateAutoFollowUp.mockReset().mockResolvedValue(undefined)
    closeTask.mockReset().mockResolvedValue(undefined)
    useUserCardStore.getState().close()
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

  it('sends staged agent changes with the comment and refreshes task and sessions', async () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    await act(() => result.current.handleSend('交接说明', undefined, changes))

    expect(addComment).toHaveBeenCalledWith({
      taskId: 1,
      content: '交接说明',
      agentChanges: changes,
    })
    expect(loadTask).toHaveBeenCalledWith(1)
    expect(fetchSessions).toHaveBeenCalledWith(1)
  })

  it('sends pure agent changes without content and does not refresh on server failure', async () => {
    addComment.mockResolvedValueOnce({ ok: false, error: '事务冲突' })
    const { result } = renderHook(() => useTaskDetailActions(1))

    let sent: boolean | undefined
    await act(async () => {
      sent = await result.current.handleSend('', undefined, changes)
    })

    expect(sent).toBe(false)
    expect(addComment).toHaveBeenCalledWith({
      taskId: 1,
      content: '',
      agentChanges: changes,
    })
    expect(loadTask).toHaveBeenCalledWith(1)
    expect(fetchSessions).not.toHaveBeenCalled()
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

  it('exposes a close failure to the confirmation sheet', async () => {
    closeTask.mockRejectedValueOnce(new Error('关闭任务失败'))
    const { result } = renderHook(() => useTaskDetailActions(1))

    let closeError: unknown
    await act(async () => {
      try {
        await result.current.handleClose()
      } catch (error) {
        closeError = error
      }
    })

    expect(closeError).toEqual(new Error('关闭任务失败'))
    expect(closeTask).toHaveBeenCalledWith(1)
  })

  it('事件引用点击导航到目标任务的对应事件', () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    act(() => {
      result.current.handleMentionClick({ type: 'taskevent', taskId: 43, eventId: 9 })
    })

    expect(mockNavigate).toHaveBeenCalledWith('/home/tasks/43?focus=event:9')
    expect(mockToastInfo).not.toHaveBeenCalled()
  })

  it('事件引用指向当前任务时也带锚点导航', () => {
    const { result } = renderHook(() => useTaskDetailActions(43))

    act(() => {
      result.current.handleMentionClick({ type: 'taskevent', taskId: 43, eventId: 9 })
    })

    expect(mockToastInfo).not.toHaveBeenCalled()
    expect(mockNavigate).toHaveBeenCalledWith('/home/tasks/43?focus=event:9')
  })

  it('用户 mention 打开用户名片', () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    act(() => {
      result.current.handleMentionClick({ type: 'user', id: '9' })
    })

    expect(useUserCardStore.getState().userId).toBe(9)
  })

  it('非法用户 mention id 不打开名片', () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    act(() => {
      result.current.handleMentionClick({ type: 'user', id: 'abc' })
    })

    expect(useUserCardStore.getState().userId).toBeNull()
  })

  it('记忆 mention 打开任务内弹层，不离开当前页', () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    act(() => {
      result.current.handleMentionClick({ type: 'memory', id: '88' })
    })

    expect(result.current.memorySheetId).toBe(88)
    expect(mockNavigate).not.toHaveBeenCalled()

    act(() => {
      result.current.closeMemorySheet()
    })

    expect(result.current.memorySheetId).toBeNull()
  })

  it('非法记忆 mention id 仍走详情页报错', () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    act(() => {
      result.current.handleMentionClick({ type: 'memory', id: 'abc' })
    })

    expect(result.current.memorySheetId).toBeNull()
    expect(mockNavigate).toHaveBeenCalledWith('/memories/abc')
  })

  it('团队 mention 导航到团队详情页', () => {
    const { result } = renderHook(() => useTaskDetailActions(1))

    act(() => {
      result.current.handleMentionClick({ type: 'team', id: '2' })
    })

    expect(mockNavigate).toHaveBeenCalledWith('/teams/2')
  })
})
