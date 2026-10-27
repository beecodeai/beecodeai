import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentsList } from '@/pages/agents/list'
import { type AgentOverview, useAgentStore } from '@/services/agent-store'

vi.mock('@/services/agent-client', () => ({ getClient: () => null }))
// 当前登录用户 id=1
vi.mock('@/app/app-controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/app-controller')>()
  return {
    ...actual,
    useOptionalAppRuntime: () => ({ user: { id: 1, isSuperAdmin: false } }),
  }
})

const overview: AgentOverview = {
  id: 1,
  computerId: 11,
  name: 'QA Agent',
  providerId: null,
  builtinModel: '',
  modelId: null,
  modelApi: null,
  reasoningEffort: null,
  toolsMode: null,
  description: '',
  runtimeType: 'claude',
  order: 2,
  createdAt: 1,
  updatedAt: 1,
  computerName: 'BPR 5 验收电脑',
  ownerUserId: 1,
  ownerDisplayName: '张三',
  modelProviderName: null,
  modelKind: 'builtin',
  modelName: null,
  canManage: true,
}

function renderList() {
  return render(
    <MemoryRouter initialEntries={['/agents']}>
      <Routes>
        <Route path="/agents" element={<AgentsList />} />
        <Route path="/agents/:id" element={<div>Agent 详情</div>} />
        <Route path="/home" element={<div>Profile reached</div>} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('AgentsList', () => {
  beforeEach(() => {
    useAgentStore.setState({
      overviews: [overview],
      overviewLoading: false,
      overviewError: null,
      overviewLoaded: true,
      fetchAgentOverviews: vi.fn().mockResolvedValue(undefined),
    })
  })

  it('渲染静态列表项：名称 + runtime logo + 顺序 + 电脑/模型', () => {
    renderList()

    expect(screen.getByText('QA Agent')).toBeInTheDocument()
    expect(screen.getByRole('img', { name: 'Claude Code' })).toBeInTheDocument()
    expect(screen.getByText('顺序 2')).toBeInTheDocument()
    expect(screen.getByText('BPR 5 验收电脑')).toBeInTheDocument()
    expect(screen.getByText('内置模型')).toBeInTheDocument()
    expect(screen.getByText('默认')).toBeInTheDocument()
    // 本人不显示负责人 tag
    expect(screen.queryByText('张三')).not.toBeInTheDocument()
  })

  it('非本人显示负责人 tag', () => {
    useAgentStore.setState({
      overviews: [{ ...overview, ownerUserId: 2, ownerDisplayName: '欧阳娜娜' }],
    })
    renderList()

    expect(screen.getByText('欧阳娜娜')).toBeInTheDocument()
  })

  it('returns to Profile instead of re-entering Agent detail history', async () => {
    render(
      <MemoryRouter initialEntries={['/home?tab=profile', '/agents/1', '/agents']} initialIndex={2}>
        <Routes>
          <Route path="/home" element={<div>Profile reached</div>} />
          <Route path="/agents" element={<AgentsList />} />
          <Route path="/agents/:id" element={<div>Agent detail history</div>} />
        </Routes>
      </MemoryRouter>,
    )

    fireEvent.click(screen.getByRole('button', { name: '返回' }))
    expect(await screen.findByText('Profile reached')).toBeInTheDocument()
  })

  it('exposes a stable named entry and navigates to Agent detail', async () => {
    renderList()

    fireEvent.click(screen.getByRole('button', { name: '打开智能体 QA Agent' }))
    expect(await screen.findByText('Agent 详情')).toBeInTheDocument()
  })

  it('长 Computer/Provider 名在副标题单行截断，不再换行撑高', () => {
    const longComputer = 'st5-20260930072321392-ac586e7c-computer-very-long-name'
    const longProvider = 'st5-20260930072321392-ac586e7c-provider-very-long-name'
    useAgentStore.setState({
      overviews: [
        {
          ...overview,
          computerName: longComputer,
          modelKind: 'provider',
          modelProviderName: longProvider,
          modelName: 'st5-agent-model',
        },
      ],
    })
    renderList()

    const subtitle = screen.getByText(longComputer).parentElement as HTMLElement
    expect(subtitle).toHaveClass('truncate')
    expect(subtitle).not.toHaveClass('flex-wrap')
    expect(screen.getByText(longProvider)).toBeInTheDocument()
  })

  it('shows a neutral label when the provider was deleted', () => {
    useAgentStore.setState({
      overviews: [
        {
          ...overview,
          providerId: 7,
          modelKind: 'provider',
          modelProviderName: null,
          modelName: 'gone-model',
        },
      ],
    })
    renderList()

    expect(screen.getByText('模型配置已删除')).toBeInTheDocument()
    expect(screen.getByText('gone-model')).toBeInTheDocument()
  })
})
