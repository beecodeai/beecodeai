import { act, render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/hooks/use-media-query', () => ({ useIsDesktop: () => true }))

const mocks = vi.hoisted(() => ({ focus: vi.fn() }))

vi.mock('@/components/tasks/task-message-editor', async () => {
  const React = await import('react')
  return {
    TaskMessageEditor: React.forwardRef(function TaskMessageEditorMock(_props, ref) {
      React.useImperativeHandle(ref, () => ({
        focus: mocks.focus,
        getMentionedAgentIds: () => [],
        insertMention: () => undefined,
        insertUserMention: () => undefined,
      }))
      return React.createElement('div', { 'data-testid': 'mock-editor' })
    }),
  }
})
vi.mock('@/components/tasks/repeat-sheet', () => ({ RepeatSheet: () => null }))
vi.mock('@/components/tasks/task-agent-sheet', () => ({ TaskAgentSheet: () => null }))
vi.mock('@/components/repo-picker', () => ({ RepoPicker: () => null }))

import { CreateTaskDialog } from '@/components/tasks/create-task-dialog'
import { useAgentStore } from '@/services/agent-store'
import { useCreateTaskStore } from '@/services/create-task-store'
import { useRepoStore } from '@/services/repo-store'
import { useTeamStore } from '@/services/team-store'
import { useUserStore } from '@/services/user-store'

function setup() {
  useTeamStore.setState({
    teams: [],
    activeTeamId: null,
    fetchTeams: async () => undefined,
  } as never)
  useRepoStore.setState({
    repos: [],
    loading: false,
    fetchRepos: async () => undefined,
  } as never)
  useAgentStore.setState({ agents: [], fetchAgents: async () => undefined } as never)
  useUserStore.setState({ users: [] } as never)
  useCreateTaskStore.setState({ open: true })
}

describe('创建任务层：打开时的延迟回焦', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.focus.mockClear()
    useCreateTaskStore.setState({ open: false })
  })

  afterEach(() => {
    vi.useRealTimers()
    for (const node of document.querySelectorAll('[data-picker]')) node.remove()
  })

  function renderDialog() {
    render(
      <MemoryRouter>
        <CreateTaskDialog />
      </MemoryRouter>,
    )
  }

  it('没有浮层时把焦点交给输入区', () => {
    setup()
    renderDialog()
    act(() => vi.advanceTimersByTime(200))
    expect(mocks.focus).toHaveBeenCalledWith({ atEnd: true })
  })

  it('选择器已打开时不抢焦点，避免 Radix 判定 focus outside 关掉浮层', () => {
    // 手机选择器面板（Drawer）用 data-picker 标记；桌面浮层用 Radix 的 popper 容器。
    const picker = document.createElement('div')
    picker.setAttribute('data-picker', '')
    document.body.append(picker)
    setup()
    renderDialog()
    act(() => vi.advanceTimersByTime(200))
    expect(mocks.focus).not.toHaveBeenCalled()
  })
})
