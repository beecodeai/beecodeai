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

describe('SetupGuide 个人资源判断', () => {
  it('加载完成前不判定，避免引导闪烁', () => {
    const { container } = renderGuide({ ready: false })
    expect(container).toBeEmptyDOMElement()
  })

  it('我个人既没有可见项目、也没有自己电脑上的 Agent 时，两个入口都显示', () => {
    // 公司里别人电脑上有 Agent 不算「我的」
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 99 }],
      loaded: true,
      loading: false,
      error: null,
    })
    renderGuide()
    expect(screen.getByRole('button', { name: '添加项目' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加 Agent' })).toBeInTheDocument()
  })

  it('我有自己电脑上的 Agent 后只剩「添加项目」', () => {
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 1 }],
      loaded: true,
      loading: false,
      error: null,
    })
    renderGuide()
    expect(screen.getByRole('button', { name: '添加项目' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加 Agent' })).not.toBeInTheDocument()
  })

  it('我有可见项目后只剩「添加 Agent」', () => {
    useRepoStore.setState({ repos: [{ id: 1 }], loading: false, error: null })
    renderGuide()
    expect(screen.queryByRole('button', { name: '添加项目' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加 Agent' })).toBeInTheDocument()
  })

  it('我有可见项目和自己电脑上的 Agent 后完全不显示', () => {
    useRepoStore.setState({ repos: [{ id: 1 }], loading: false, error: null })
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 1 }],
      loaded: true,
      loading: false,
      error: null,
    })
    const { container } = renderGuide()
    expect(container).toBeEmptyDOMElement()
  })

  it('已有任务时降级为准备提示，不再断言「还没有任务」', () => {
    // 有可见项目、没有自己电脑上的 Agent，且首页已有任务
    useRepoStore.setState({ repos: [{ id: 1 }], loading: false, error: null })
    useAgentStore.setState({
      agents: [{ id: 11, computerId: 99 }],
      loaded: true,
      loading: false,
      error: null,
    })
    renderGuide({ hasTasks: true })

    expect(screen.getByText('你还没有自己电脑上的 Agent，添加后才能创建任务')).toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '添加项目' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加 Agent' })).toBeInTheDocument()
  })

  it('已有任务且两个个人资源都缺时，提示同时列出缺项', () => {
    renderGuide({ hasTasks: true })

    expect(
      screen.getByText('你还没有可用的项目和自己电脑上的 Agent，添加后才能创建任务'),
    ).toBeInTheDocument()
    expect(screen.queryByText('还没有任务')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加项目' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加 Agent' })).toBeInTheDocument()
  })
})
