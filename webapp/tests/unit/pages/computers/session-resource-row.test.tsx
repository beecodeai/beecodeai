import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SessionResourceRow } from '@/pages/computers/session-resource-row'

const session = {
  sessionId: 'session-1',
  taskId: 'task-1',
  agentId: 'agent-1',
  runtimeType: 'claude',
  taskTitle: 'Resource task',
  agentDisplayName: 'Agent',
  isolation: 'cgroup' as const,
  cpu: { cores: 1, quotaCores: 2, throttleRatio: 0.25 },
  memory: { currentBytes: 1024, peakBytes: 2048, maxBytes: 4096, oomKilled: true },
  io: { readBps: 100, writeBps: 200 },
  pids: { current: 3, max: 10 },
  breaker: { state: 'interrupted' as const, dimension: 'cpu', since: 1 },
  activity: {
    status: 'turn_running' as const,
    runtimeOutputAgeMs: 1200,
    turnAgeMs: 3400,
    idleDeadlineMs: null,
  },
}

describe('SessionResourceRow', () => {
  it('shows complete resource and activity facts and keeps row actions distinct', () => {
    const onClick = vi.fn()
    const onClose = vi.fn()
    render(
      <SessionResourceRow
        session={session}
        taskTitle="Resource task"
        taskReference="BeeCodeAI#201"
        agentName="Builder Agent"
        closing={false}
        onClick={onClick}
        onClose={onClose}
      />,
    )

    expect(screen.getByText('BeeCodeAI#201')).toBeInTheDocument()
    expect(screen.getByText('Builder Agent')).toBeInTheDocument()
    expect(screen.getByText('运行中 · 3 秒')).toBeInTheDocument()
    expect(screen.getByText('被压制(CPU)')).toBeInTheDocument()
    expect(screen.getByText('⚡限流25%')).toBeInTheDocument()
    expect(screen.getByText('⚠️OOM')).toBeInTheDocument()
    expect(screen.getByText(/IO 读 100 B\/s · 写 200 B\/s/)).toBeInTheDocument()
    expect(screen.getByText('进程 3/10')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: '打开对话 Resource task' }))
    expect(onClick).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByTitle('关闭对话并释放资源'))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(onClick).toHaveBeenCalledTimes(1)
  })

  it('shows background task with the last output age', () => {
    render(
      <SessionResourceRow
        session={{
          ...session,
          activity: {
            status: 'background_running',
            runtimeOutputAgeMs: 30_000,
            turnAgeMs: null,
            idleDeadlineMs: null,
          },
        }}
        taskReference="BeeCodeAI#201"
        agentName="Builder Agent"
        closing={false}
        onClick={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('后台任务 · 输出 30 秒前')).toBeInTheDocument()
  })

  it('prioritizes the idle deadline over old output age', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-15T08:00:00Z'))
    render(
      <SessionResourceRow
        session={{
          ...session,
          activity: {
            status: 'idle',
            runtimeOutputAgeMs: 60_000,
            turnAgeMs: null,
            idleDeadlineMs: Date.now() + 30_000,
          },
        }}
        taskReference="BeeCodeAI#201"
        agentName="Builder Agent"
        closing={false}
        onClick={vi.fn()}
        onClose={vi.fn()}
      />,
    )
    expect(screen.getByText('空闲 · 剩余 30 秒')).toBeInTheDocument()
    vi.useRealTimers()
  })
})
