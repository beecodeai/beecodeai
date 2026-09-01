import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SessionInfoSheet } from '@/components/chat/session-info-sheet'

const copy = vi.fn()
vi.mock('@/hooks/use-clipboard', () => ({ useClipboard: () => ({ copy, copied: false }) }))

describe('SessionInfoSheet Git changes', () => {
  it('shows normal and untracked paths once, and rename paths from old to new without altering spaces or Unicode', () => {
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        gitInfo={{
          status: 'git',
          branch: { kind: 'branch', name: 'main' },
          isClean: false,
          changes: [
            { code: 'M.', path: 'modified.ts' },
            { code: '??', path: 'untracked file.txt' },
            { code: 'R.', path: 'sub/新 name.txt', oldPath: 'sub/旧 name.txt' },
          ],
        }}
      />,
    )

    expect(screen.getByText(/M\. modified\.ts/)).toBeInTheDocument()
    expect(screen.getByText(/\?\? untracked file\.txt/)).toBeInTheDocument()
    expect(screen.getByText(/R\. sub\/旧 name\.txt -> sub\/新 name\.txt/)).toBeInTheDocument()
    expect(screen.queryByText(/R\. sub\/新 name\.txt -> sub\/旧 name\.txt/)).not.toBeInTheDocument()
  })
})

describe('SessionInfoSheet central state facts', () => {
  it('shows stable identity IDs and copies a readable Session reference', () => {
    copy.mockClear()
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        sessionId={3344}
        taskId={43124}
        taskTitle="系统提示词优化-关于链接"
        repoName="beecodeai"
        agentId={53}
        agentName="example"
        computerId={1}
        computerName="example"
      />,
    )

    expect(screen.getByText('3344')).toBeInTheDocument()
    expect(screen.getByText('example（ID：53）')).toBeInTheDocument()
    expect(screen.getByText('example（ID：1）')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '复制会话引用' }))
    expect(copy).toHaveBeenCalledWith(
      [
        '任务：[系统提示词优化-关于链接](mention://task/43124)（beecodeai#43124）',
        'Session ID：3344',
        'Agent：example（ID：53）',
        'Computer：example（ID：1）',
      ].join('\n'),
    )
  })

  it('shows raw desired, observed, Computer ownership, and reachability facts without projected status text', () => {
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        desiredState="ended"
        desiredReason="close"
        lastStatus="turn_running"
        lastStatusAt={100}
        computerName="Workstation"
        computerId="computer-a"
        reachability="offline"
      />,
    )

    expect(screen.getByText('期望状态')).toBeInTheDocument()
    expect(screen.getByText('ended')).toBeInTheDocument()
    expect(screen.getByText('期望原因')).toBeInTheDocument()
    expect(screen.getByText('close')).toBeInTheDocument()
    expect(screen.getByText('最后观测')).toBeInTheDocument()
    expect(screen.getByText(/执行中（记录于/)).toBeInTheDocument()
    expect(screen.queryByText('展示状态')).not.toBeInTheDocument()
    expect(screen.queryByText('stopping')).not.toBeInTheDocument()
    expect(screen.getByText('Computer')).toBeInTheDocument()
    expect(screen.getByText('Workstation（ID：computer-a）')).toBeInTheDocument()
    expect(screen.getByText('可达性')).toBeInTheDocument()
    expect(screen.getByText('offline')).toBeInTheDocument()
  })
})

describe('SessionInfoSheet runtime facts', () => {
  it('shows and copies the exact available workdir', () => {
    copy.mockClear()
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        workdirFact={{ status: 'available', value: '/tmp/精确 path ' }}
        resourceFact={{ status: 'available', currentBytes: 0, processCount: 0 }}
      />,
    )

    const workdir = screen.getByText('/tmp/精确 path', { exact: true })
    expect(workdir.textContent).toBe('/tmp/精确 path ')
    fireEvent.click(screen.getByRole('button', { name: '复制' }))
    expect(copy).toHaveBeenCalledWith('/tmp/精确 path ')
    expect(screen.getByText('0 B · 0 个进程')).toBeInTheDocument()
  })

  it.each([
    [{ status: 'loading' as const }, '正在加载工作目录…'],
    [
      { status: 'unavailable' as const, reason: 'ended' as const },
      '当前 Runtime 已结束，工作目录不可用',
    ],
    [{ status: 'offline' as const, message: 'Computer 离线' }, 'Computer 离线'],
    [{ status: 'error' as const, message: 'Daemon 响应失败' }, 'Daemon 响应失败'],
  ])('shows non-available workdir state without a copy button', (workdirFact, text) => {
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        workdirFact={workdirFact}
        resourceFact={{ status: 'empty' }}
        onRetryWorkdir={vi.fn()}
      />,
    )
    expect(screen.getByText(text)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: '复制' })).not.toBeInTheDocument()
  })

  it('distinguishes an empty resource snapshot from stale values and retries each fact separately', () => {
    const retryWorkdir = vi.fn()
    const retryResource = vi.fn()
    const { rerender } = render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        workdirFact={{ status: 'error', message: 'status failed' }}
        resourceFact={{ status: 'empty' }}
        onRetryWorkdir={retryWorkdir}
        onRetryResource={retryResource}
      />,
    )
    expect(screen.getByText('无当前活跃资源记录')).toBeInTheDocument()
    expect(screen.queryByText(/0 B/)).not.toBeInTheDocument()
    const retryButtons = screen.getAllByRole('button', { name: '重试' })
    fireEvent.click(retryButtons[0]!)
    fireEvent.click(retryButtons[1]!)
    expect(retryWorkdir).toHaveBeenCalledOnce()
    expect(retryResource).toHaveBeenCalledOnce()

    rerender(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        workdirFact={{ status: 'loading' }}
        resourceFact={{
          status: 'stale',
          currentBytes: 1048576,
          processCount: 2,
          fetchedAt: 100,
          message: '刷新失败',
        }}
      />,
    )
    expect(screen.getByText(/上次数据/)).toBeInTheDocument()
    expect(screen.getByText(/1.0 MB · 2 个进程/)).toBeInTheDocument()
    expect(screen.getByText(/刷新失败/)).toBeInTheDocument()
  })
})
