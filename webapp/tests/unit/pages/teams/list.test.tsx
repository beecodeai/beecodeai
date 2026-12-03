import { fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TeamsList } from '@/pages/teams/list'
import { useTeamStore } from '@/services/team-store'

const { fetchTeamsMock } = vi.hoisted(() => ({ fetchTeamsMock: vi.fn() }))

function team(id: number, name: string, repoCount = 1) {
  return {
    id,
    name,
    description: null,
    ownerUserId: 1,
    repoCount,
    openTaskCount: 0,
    createdAt: 1,
    updatedAt: 1,
  }
}

function renderList() {
  return render(
    <MemoryRouter>
      <TeamsList />
    </MemoryRouter>,
  )
}

describe('TeamsList 搜索', () => {
  beforeEach(() => {
    fetchTeamsMock.mockReset()
    useTeamStore.setState({
      teams: [team(1, '验收团队'), team(2, '验收第二团队')],
      loading: false,
      error: null,
      fetchTeams: fetchTeamsMock,
    })
  })

  it('按关键字过滤，清空后恢复全部', () => {
    renderList()

    const input = screen.getByPlaceholderText('搜索团队')
    fireEvent.change(input, { target: { value: '第二' } })
    expect(screen.getByText('验收第二团队')).toBeInTheDocument()
    expect(screen.queryByText('验收团队')).not.toBeInTheDocument()

    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByText('验收团队')).toBeInTheDocument()
    expect(screen.getByText('验收第二团队')).toBeInTheDocument()
  })

  it('清空按钮恢复全部团队', () => {
    renderList()

    fireEvent.change(screen.getByPlaceholderText('搜索团队'), { target: { value: '第二' } })
    expect(screen.queryByText('验收团队')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }))
    expect((screen.getByPlaceholderText('搜索团队') as HTMLInputElement).value).toBe('')
    expect(screen.getByText('验收团队')).toBeInTheDocument()
    expect(screen.getByText('验收第二团队')).toBeInTheDocument()
  })

  it('无匹配时显示空态', () => {
    renderList()

    fireEvent.change(screen.getByPlaceholderText('搜索团队'), { target: { value: '不存在' } })
    expect(screen.getByText('没有匹配的团队')).toBeInTheDocument()
  })
})
