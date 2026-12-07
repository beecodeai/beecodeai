import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SessionInfoSheet } from '@/components/chat/session-info-sheet'

const copy = vi.fn()
vi.mock('@/hooks/use-clipboard', () => ({ useClipboard: () => ({ copy, copied: false }) }))

describe('SessionInfoSheet', () => {
  it('shows the approved identity, state, runtime and context layout without observation time', () => {
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        sessionId={3344}
        taskId={43156}
        taskTitle="会话信息"
        repoName="beecodeai"
        agentId={53}
        agentName="agent-example"
        computerId={1}
        computerName="computer-example"
        reachability="online"
        desiredState="active"
        lastStatus="turn_running"
        runtimeInfo={{
          runtime: 'claude',
          context: {
            status: 'available',
            value: {
              contextWindow: 256_000,
              tokensUsed: 156_876,
              tokensLeft: 99_124,
              usagePercent: 61.28,
            },
            source: 'claude.sdk.getContextUsage',
            observedAt: 1,
          },
          model: {
            status: 'available',
            value: 'claude-opus-4-1',
            source: 'claude.sdk.getContextUsage',
            observedAt: 1,
          },
          reasoningEffort: { status: 'unavailable', reason: 'no_data', message: '暂无' },
        }}
      />,
    )

    expect(screen.getByRole('heading', { name: '会话信息' })).toBeInTheDocument()
    expect(screen.getByText('agent-example')).toBeInTheDocument()
    expect(screen.getByText('computer-example')).toBeInTheDocument()
    expect(screen.getByText('对话 3344')).toBeInTheDocument()
    expect(screen.getByText('电脑状态')).toBeInTheDocument()
    expect(screen.getByText('期望状态')).toBeInTheDocument()
    expect(screen.getByText('活跃')).toBeInTheDocument()
    expect(screen.getByText('观测状态')).toBeInTheDocument()
    expect(screen.getByText('claude')).toBeInTheDocument()
    expect(screen.getByText('claude-opus-4-1')).toBeInTheDocument()
    expect(screen.getByText('156k / 256k')).toBeInTheDocument()
    expect(screen.getByText('61%')).toBeInTheDocument()
    expect(screen.getByText('已使用 156k')).toBeInTheDocument()
    expect(screen.getByText('剩余 99k')).toBeInTheDocument()
    expect(screen.queryByText(/记录于|观测时间|仅统计/)).not.toBeInTheDocument()
  })

  it('formats a 1M context window as 1M instead of 1000k', () => {
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        runtimeInfo={{
          runtime: 'claude',
          context: {
            status: 'available',
            value: {
              contextWindow: 1_000_000,
              tokensUsed: 159_000,
              tokensLeft: 841_000,
              usagePercent: 15.9,
            },
            source: 'claude.sdk.getContextUsage',
            observedAt: 1,
          },
          model: { status: 'available', value: 'glm-5.3-flash', source: 'test', observedAt: 1 },
          reasoningEffort: { status: 'unavailable', reason: 'no_data', message: '暂无' },
        }}
      />,
    )

    expect(screen.getByText('159k / 1M')).toBeInTheDocument()
    expect(screen.getByText('剩余 841k')).toBeInTheDocument()
  })

  it('shows unavailable runtime fields as 暂无 and copies the readable Session reference', () => {
    copy.mockClear()
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        sessionId={3344}
        taskId={43156}
        taskTitle="会话信息"
        repoName="beecodeai"
        agentId={53}
        agentName="agent-example"
        computerId={1}
        computerName="computer-example"
        runtimeInfo={{
          runtime: 'codex',
          context: { status: 'unavailable', reason: 'no_data', message: '暂无上下文' },
          model: { status: 'unavailable', reason: 'no_data', message: '暂无模型' },
          reasoningEffort: { status: 'unavailable', reason: 'no_data', message: '暂无强度' },
        }}
      />,
    )

    expect(screen.getAllByText('暂无').length).toBeGreaterThanOrEqual(3)
    expect(screen.queryByText('暂无上下文')).not.toBeInTheDocument()
    expect(screen.queryByText('暂无模型')).not.toBeInTheDocument()
    expect(screen.queryByText('暂无强度')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '复制对话引用' }))
    expect(copy).toHaveBeenCalledWith(
      [
        '任务：[会话信息](mention://task/43156)（beecodeai#43156）',
        '对话 ID：3344',
        '智能体：agent-example（ID：53）',
        '电脑：computer-example（ID：1）',
      ].join('\n'),
    )
  })

  it('shows the context compaction count when provided', () => {
    render(<SessionInfoSheet open onClose={vi.fn()} compactionCount={3} />)

    expect(screen.getByText('上下文压缩')).toBeInTheDocument()
    expect(screen.getByText('3 次')).toBeInTheDocument()
  })

  it('hides the compaction row when the count is unknown', () => {
    render(<SessionInfoSheet open onClose={vi.fn()} />)

    expect(screen.queryByText('上下文压缩')).not.toBeInTheDocument()
  })

  it('labels resource values as current-session facts and copies the exact workdir', () => {
    copy.mockClear()
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        workdirFact={{ status: 'available', value: '/tmp/精确 path ' }}
        resourceFact={{ status: 'available', currentBytes: 1048576, processCount: 2 }}
      />,
    )

    expect(screen.getByText('当前对话内存')).toBeInTheDocument()
    expect(screen.getByText('1.0 MiB')).toBeInTheDocument()
    expect(screen.getByText('当前对话进程')).toBeInTheDocument()
    expect(screen.getByText('2 个')).toBeInTheDocument()
    const workdir = screen.getByText('/tmp/精确 path', { exact: true })
    expect(workdir.textContent).toBe('/tmp/精确 path ')
    fireEvent.click(screen.getByRole('button', { name: '复制工作目录' }))
    expect(copy).toHaveBeenCalledWith('/tmp/精确 path ')
  })

  it('shows Git branch, change count, status codes and exact paths', () => {
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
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

    expect(screen.getByText('main')).toBeInTheDocument()
    expect(screen.getByText('· 3 个改动文件')).toBeInTheDocument()
    expect(screen.getByText('M.')).toBeInTheDocument()
    expect(screen.getByText('modified.ts')).toBeInTheDocument()
    expect(screen.getByText('??')).toBeInTheDocument()
    expect(screen.getByText('untracked file.txt')).toBeInTheDocument()
    expect(screen.getByText('sub/旧 name.txt → sub/新 name.txt')).toBeInTheDocument()
  })

  it('长 Computer/Agent 名在描述区允许换行、不横向溢出', () => {
    const longComputer = 'st5-20260930072321392-ac586e7c-computer-very-long-name'
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        sessionId={3344}
        computerId={1}
        computerName={longComputer}
      />,
    )

    const name = screen.getByText(longComputer)
    expect(name).toHaveClass('min-w-0')
    const description = name.parentElement as HTMLElement
    expect(description).toHaveClass('break-words')
  })
})
