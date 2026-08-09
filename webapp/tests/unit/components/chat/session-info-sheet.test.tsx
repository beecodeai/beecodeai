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
