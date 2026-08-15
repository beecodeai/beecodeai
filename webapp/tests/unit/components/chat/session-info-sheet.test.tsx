import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SessionInfoSheet } from '@/components/chat/session-info-sheet'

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
  it('shows desired, last observed, Computer ownership, reachability, and projected state separately', () => {
    render(
      <SessionInfoSheet
        open
        onClose={vi.fn()}
        contextUsage={null}
        desiredState="ended"
        desiredReason="close"
        lastStatus="turn_running"
        lastStatusAt={100}
        presentationState="closing"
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
    expect(screen.getByText('展示状态')).toBeInTheDocument()
    expect(screen.getByText('closing')).toBeInTheDocument()
    expect(screen.getByText('Computer')).toBeInTheDocument()
    expect(screen.getByText('Workstation（computer-a）')).toBeInTheDocument()
    expect(screen.getByText('可达性')).toBeInTheDocument()
    expect(screen.getByText('offline')).toBeInTheDocument()
  })
})
