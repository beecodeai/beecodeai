import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/app/app-controller', () => ({
  useAppRuntime: () => ({ user: { id: 7 } }),
}))
vi.mock('@/services/agent-client', () => ({
  onStatus: () => () => {},
  getClient: () => null,
}))

import { SetupGuide } from '@/pages/tasks/list'
import { useAgentStore } from '@/services/agent-store'
import { useRepoStore } from '@/services/repo-store'

const myComputers = [{ id: 1, ownerUserId: 7 }]

function renderGuide(
  overrides: { ready?: boolean; hasTasks?: boolean; computers?: typeof myComputers } = {},
) {
  return render(
    <MemoryRouter>
      <SetupGuide
        myComputers={overrides.computers ?? myComputers}
        ready={overrides.ready ?? true}
        hasTasks={overrides.hasTasks ?? false}
      />
    </MemoryRouter>,
  )
}

beforeEach(() => {
  useRepoStore.setState({ repos: [], loading: false, error: null })
  useAgentStore.setState({ agents: [], loaded: true, loading: false, error: null })
})

describe('SetupGuide 创建任务门槛', () => {
  it('加载完成前不判定，避免引导闪烁', () => {
    const { container } = renderGuide({ ready: false })
    expect(container).toBeEmptyDOMElement()
  })

  it('没有代码库、也没有任何智能体时，两个入口都显示', () => {
    renderGuide()
    expect(screen.getByRole('button', { name: '添加代码库' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加智能体' })).toBeInTheDocument()
  })

  it('别人电脑上的智能体也算可用，不再要求「自己电脑上的」', () => {
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 99 }],
      loaded: true,
      loading: false,
      error: null,
    })
    renderGuide()
    expect(screen.getByRole('button', { name: '添加代码库' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加智能体' })).not.toBeInTheDocument()
  })

  it('有代码库、有共享智能体后完全不显示', () => {
    useRepoStore.setState({ repos: [{ id: 1 }], loading: false, error: null })
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 99 }],
      loaded: true,
      loading: false,
      error: null,
    })
    const { container } = renderGuide()
    expect(container).toBeEmptyDOMElement()
  })

  it('有代码库、没有智能体、有自己电脑时只提示添加智能体', () => {
    useRepoStore.setState({ repos: [{ id: 1 }], loading: false, error: null })
    renderGuide()
    expect(screen.queryByRole('button', { name: '添加代码库' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加智能体' })).toBeInTheDocument()
  })

  it('有代码库、没有智能体、也没有自己电脑时引导添加电脑', () => {
    useRepoStore.setState({ repos: [{ id: 1 }], loading: false, error: null })
    renderGuide({ computers: [] })
    expect(screen.queryByRole('button', { name: '添加智能体' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加电脑' })).toBeInTheDocument()
  })

  it('已有任务时降级为准备提示，不再断言「还没有任务」', () => {
    useRepoStore.setState({ repos: [{ id: 1 }], loading: false, error: null })
    renderGuide({ hasTasks: true })

    expect(screen.getByText('你还没有可用的智能体，添加后才能创建任务')).toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加代码库' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加智能体' })).toBeInTheDocument()
  })

  it('已有任务且两个资源都缺时，提示同时列出缺项', () => {
    renderGuide({ hasTasks: true })

    expect(screen.getByText('你还没有可用的代码库和智能体，添加后才能创建任务')).toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加代码库' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加智能体' })).toBeInTheDocument()
  })
})
