import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { RepoCheckList } from '@/components/repo-check-list'
import { RepoPicker } from '@/components/repo-picker'
import { RepoButtonGroup } from '@/components/tasks/repo-button-group'

const repo = (id: number, name: string, overrides: Record<string, unknown> = {}) => ({
  id,
  name,
  repoType: 'git' as const,
  gitUrl: `git@github.com:g/${name}.git`,
  localPath: null,
  pinnedAt: null,
  description: null,
  ...overrides,
})

const repos = [
  repo(1, 'alpha'),
  repo(2, 'beta', { pinnedAt: 100 }),
  repo(3, 'gamma', { repoType: 'local_path' as const, localPath: '~/dev/gamma' }),
]

describe('RepoCheckList', () => {
  it('已选置顶、锁定项固定勾选并标「归属」，搜索就地过滤', () => {
    const onToggle = vi.fn()
    render(
      <RepoCheckList
        repos={repos}
        selectedIds={[2]}
        lockedIds={[3]}
        lockedLabel="归属"
        onToggle={onToggle}
      />,
    )
    const rows = screen.getAllByRole('button')
    expect(rows[0]).toHaveTextContent('gamma')
    expect(rows[1]).toHaveTextContent('beta')
    expect(rows[2]).toHaveTextContent('alpha')
    expect(screen.getByText('归属')).toBeInTheDocument()

    // 锁定项点击不触发 onToggle
    fireEvent.click(rows[0])
    expect(onToggle).not.toHaveBeenCalled()
    fireEvent.click(rows[1])
    expect(onToggle).toHaveBeenCalledWith(2)

    fireEvent.change(screen.getByLabelText('搜索代码库'), { target: { value: 'alpha' } })
    expect(screen.getByText('alpha')).toBeInTheDocument()
    expect(screen.queryByText('beta')).not.toBeInTheDocument()

    fireEvent.click(screen.getByLabelText('清空搜索'))
    expect(screen.getByText('beta')).toBeInTheDocument()
  })

  it('未选/未锁定的项内置顶优先', () => {
    render(<RepoCheckList repos={repos} selectedIds={[]} onToggle={vi.fn()} />)
    const rows = screen.getAllByRole('button')
    expect(rows[0]).toHaveTextContent('beta')
    expect(rows[1]).toHaveTextContent('alpha')
    expect(rows[2]).toHaveTextContent('gamma')
  })

  it('搜索无命中给空态', () => {
    render(<RepoCheckList repos={repos} selectedIds={[]} onToggle={vi.fn()} />)
    fireEvent.change(screen.getByLabelText('搜索代码库'), { target: { value: 'zzz' } })
    expect(screen.getByText('没有找到匹配的代码库')).toBeInTheDocument()
  })
})

describe('RepoButtonGroup empty state', () => {
  it('uses the provided empty text when the team only has unavailable repos', () => {
    render(
      <RepoButtonGroup
        repos={[]}
        allRepos={[]}
        onSelect={vi.fn()}
        emptyText="代码库创建中或创建失败，暂不可用"
      />,
    )
    expect(screen.getByText('代码库创建中或创建失败，暂不可用')).toBeInTheDocument()
  })
})

describe('RepoPicker', () => {
  it('点行即选并关闭；当前项置灰标「当前」；搜索过滤', () => {
    const onSelect = vi.fn()
    const onClose = vi.fn()
    render(
      <RepoPicker
        visible
        title="选择代码库"
        repos={repos}
        disabledId={1}
        showCurrent
        onSelect={onSelect}
        onClose={onClose}
      />,
    )
    // PickerModal 行没有 aria-label，无障碍名包含副行与「当前」，用文本定位行
    expect(screen.getByText('alpha').closest('button')).toBeDisabled()
    expect(screen.getByText('当前')).toBeInTheDocument()

    fireEvent.click(screen.getByText('beta').closest('button') as HTMLButtonElement)
    expect(onSelect).toHaveBeenCalledWith(2)
    expect(onClose).toHaveBeenCalled()

    fireEvent.change(screen.getByLabelText('搜索代码库'), { target: { value: 'gamma' } })
    expect(screen.getByText('gamma')).toBeInTheDocument()
    expect(screen.queryByText('beta')).not.toBeInTheDocument()
  })

  it('默认不把 disabled 行置顶、不画选中圆点', () => {
    const list = [repo(1, 'alpha'), repo(2, 'beta'), repo(3, 'gamma')]
    render(
      <RepoPicker
        visible
        title="引用代码库"
        repos={list}
        disabledId={2}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    const text = document.body.textContent ?? ''
    expect(text.indexOf('alpha')).toBeLessThan(text.indexOf('beta'))
    expect(text.indexOf('beta')).toBeLessThan(text.indexOf('gamma'))
    expect(document.querySelectorAll('div.bg-primary')).toHaveLength(0)
  })

  it('currentFirst 时当前项置顶并显示选中圆点', () => {
    const list = [repo(1, 'alpha'), repo(2, 'beta'), repo(3, 'gamma')]
    render(
      <RepoPicker
        visible
        title="选择代码库"
        repos={list}
        disabledId={2}
        showCurrent
        currentFirst
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    const text = document.body.textContent ?? ''
    expect(text.indexOf('beta')).toBeLessThan(text.indexOf('alpha'))
    expect(document.querySelectorAll('div.bg-primary')).toHaveLength(1)
  })

  it('搜索命中 Git 地址 / 本地路径', () => {
    render(
      <RepoPicker visible title="选择代码库" repos={repos} onSelect={vi.fn()} onClose={vi.fn()} />,
    )
    const input = screen.getByLabelText('搜索代码库')
    fireEvent.change(input, { target: { value: 'github.com/g/beta' } })
    expect(screen.getByText('beta')).toBeInTheDocument()
    expect(screen.queryByText('alpha')).not.toBeInTheDocument()

    fireEvent.change(input, { target: { value: '~/dev/gamma' } })
    expect(screen.getByText('gamma')).toBeInTheDocument()
    expect(screen.queryByText('beta')).not.toBeInTheDocument()
  })

  it('空候选：无查询显示 emptyText，有查询显示未匹配', () => {
    render(
      <RepoPicker visible title="引用代码库" repos={[]} onSelect={vi.fn()} onClose={vi.fn()} />,
    )
    expect(screen.getByText('暂无代码库')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('搜索代码库'), { target: { value: 'x' } })
    expect(screen.getByText('没有找到匹配的代码库')).toBeInTheDocument()
  })

  it('description 模式显示描述且不标「当前」', () => {
    render(
      <RepoPicker
        visible
        title="引用代码库"
        repos={[repo(1, 'alpha', { description: '描述 A' })]}
        disabledId={1}
        subtitle="description"
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('描述 A')).toBeInTheDocument()
    expect(screen.queryByText('当前')).not.toBeInTheDocument()
  })
})

describe('RepoButtonGroup', () => {
  it('无代码库且不允许无库时给空态文案', () => {
    render(<RepoButtonGroup repos={[]} allRepos={repos} selectedId={null} onSelect={vi.fn()} />)
    expect(
      screen.getByText('这个团队还没有代码库。请先到代码库页创建「临时目录」库，再回来建任务。'),
    ).toBeInTheDocument()
  })

  it('默认平铺 4 个，其余从「更多…」弹层选择', () => {
    const many = Array.from({ length: 6 }, (_, index) => repo(index + 1, `r${index + 1}`))
    const onSelect = vi.fn()
    render(<RepoButtonGroup repos={many} allRepos={many} selectedId={1} onSelect={onSelect} />)
    fireEvent.click(screen.getByRole('button', { name: '更多…' }))
    fireEvent.click(screen.getByText('r5').closest('button') as HTMLButtonElement)
    expect(onSelect).toHaveBeenCalledWith(5)
  })

  it('弹层只列出当前团队的库', () => {
    const teamRepos = Array.from({ length: 5 }, (_, index) => repo(index + 1, `r${index + 1}`))
    const otherTeamRepo = repo(99, 'other-team')
    render(
      <RepoButtonGroup
        repos={teamRepos}
        allRepos={[...teamRepos, otherTeamRepo]}
        selectedId={1}
        onSelect={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '更多…' }))
    expect(screen.getByText('r5')).toBeInTheDocument()
    expect(screen.queryByText('other-team')).not.toBeInTheDocument()
  })

  it('选中库不在平铺前 4 个时补一个选中 chip', () => {
    const many = Array.from({ length: 6 }, (_, index) => repo(index + 1, `r${index + 1}`))
    render(<RepoButtonGroup repos={many} allRepos={many} selectedId={6} onSelect={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'r6' })).toHaveClass('bg-foreground')
  })

  it('不再渲染无库选项', () => {
    render(
      <RepoButtonGroup repos={[repos[0]]} allRepos={repos} selectedId={null} onSelect={vi.fn()} />,
    )
    expect(screen.queryByRole('button', { name: '无代码库（临时工作区）' })).not.toBeInTheDocument()
  })
})
