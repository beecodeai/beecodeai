import { fireEvent, render, screen, within } from '@testing-library/react'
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
    expect(screen.getByText('暂无代码库，请先在设置中创建')).toBeInTheDocument()
  })

  it('默认平铺 4 个，其余「展开全部 N」就地展开/收起', () => {
    const many = Array.from({ length: 6 }, (_, index) => repo(index + 1, `r${index + 1}`))
    render(<RepoButtonGroup repos={many} allRepos={many} selectedId={1} onSelect={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'r5' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '展开全部 6' }))
    expect(screen.getByRole('button', { name: 'r5' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'r6' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '收起' }))
    expect(screen.queryByRole('button', { name: 'r5' })).not.toBeInTheDocument()
  })

  it('选中库不在平铺前 4 个时补一个选中 chip', () => {
    const many = Array.from({ length: 6 }, (_, index) => repo(index + 1, `r${index + 1}`))
    render(<RepoButtonGroup repos={many} allRepos={many} selectedId={6} onSelect={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'r6' })).toHaveClass('bg-foreground')
  })

  it('allowNone 时末尾渲染无库胶囊，点击走 onSelectNone', () => {
    const onSelectNone = vi.fn()
    render(
      <RepoButtonGroup
        repos={[repos[0]]}
        allRepos={repos}
        selectedId={null}
        onSelect={vi.fn()}
        allowNone
        noneSelected
        onSelectNone={onSelectNone}
      />,
    )
    const none = screen.getByRole('button', { name: '无代码库（临时工作区）' })
    expect(none).toHaveClass('bg-foreground')
    fireEvent.click(none)
    expect(onSelectNone).toHaveBeenCalled()
  })
})
