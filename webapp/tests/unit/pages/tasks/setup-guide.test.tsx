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

function renderGuide(overrides: { ready?: boolean; computers?: typeof myComputers } = {}) {
  return render(
    <MemoryRouter>
      <SetupGuide
        myComputers={overrides.computers ?? myComputers}
        ready={overrides.ready ?? true}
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
})
