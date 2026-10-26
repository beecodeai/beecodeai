import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { GitConfigSyncFailuresCard } from '@/pages/git-config-sync-failures-card'
import { useGitConfigStore } from '@/services/git-config-store'

function renderCard() {
  return render(
    <MemoryRouter>
      <GitConfigSyncFailuresCard />
    </MemoryRouter>,
  )
}

afterEach(() => {
  useGitConfigStore.getState().reset()
})

describe('GitConfigSyncFailuresCard', () => {
  it('读取失败时显示错误与重试，而不是空态', () => {
    useGitConfigStore.setState({
      failures: null,
      failuresError: '读取同步失败列表失败，请检查网络后重试。',
    })
    renderCard()
    expect(screen.getByText('读取同步失败列表失败，请检查网络后重试。')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.queryByText('没有同步失败的代码库或团队')).not.toBeInTheDocument()
  })

  it('已删团队只展示中性副行，不引导去已不存在的成员页', () => {
    useGitConfigStore.setState({
      failures: {
        repos: [],
        teams: [
          {
            kind: 'team',
            id: 4,
            name: '已删团队',
            deleted: true,
            error: '连接 Gitea 失败',
          },
        ],
      },
      failuresError: null,
    })
    renderCard()
    expect(screen.getByText('Gitea 同步未完成（可能仍有访问）')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '重试' })).toBeInTheDocument()
    expect(screen.queryByText('查看团队')).not.toBeInTheDocument()
  })
})
