import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { AgentMemoryView } from '@/lib/schemas/memories-api'
import { MemoryEditor, MemoryTitle } from '@/pages/memories/presentation'

const memory = {
  id: 12,
  scope: 'agent',
  memoryPoolId: 1,
  repoId: null,
  name: 'PS5.1 用 taskkill 回收进程树',
  content: '正文',
  maintainedBy: 'human',
  createdTaskId: null,
  createdTaskRepoName: null,
  createdAgentId: null,
  lastUsedTaskId: null,
  usedTaskCount: 0,
  lastActivatedAt: 1,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  status: 'active',
  rank: 1,
  contentTokens: 2,
  reinforceNotes: [],
} satisfies AgentMemoryView

describe('Memory name presentation', () => {
  it('uses name as the title and exposes an explicit legacy fallback', () => {
    const { rerender } = render(<MemoryTitle memory={memory} />)
    expect(screen.getByRole('heading')).toHaveTextContent(memory.name)

    rerender(<MemoryTitle memory={{ ...memory, name: null }} />)
    expect(screen.getByRole('heading')).toHaveTextContent('未命名 Memory #12')
  })

  it('shows the shared token count and blocks names over 20 tokens', () => {
    const props = {
      editor: { mode: 'add', memory: null } as const,
      content: '正文',
      saving: false,
      onNameChange: vi.fn(),
      onContentChange: vi.fn(),
      onClose: vi.fn(),
      onSave: vi.fn(),
    }
    const { rerender } = render(<MemoryEditor {...props} name={'a'.repeat(80)} />)
    expect(screen.getByText('20 / 20 tokens')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeEnabled()

    rerender(<MemoryEditor {...props} name={'a'.repeat(81)} />)
    expect(screen.getByText('21 / 20 tokens')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  })
})
