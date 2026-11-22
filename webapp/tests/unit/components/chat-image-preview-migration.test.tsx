import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ToolUseBlockView } from '@/components/chat/blocks/tool-use-block-view'
import { ReadToolView } from '@/components/chat/file-tool-views'

vi.mock('@/utils/platform', () => ({
  isCapacitor: () => false,
  isMacos: () => false,
  isTouchPrimary: () => true,
}))
vi.mock('@/lib/shiki', () => ({
  SHIKI_MAX_INPUT_LENGTH: 100 * 1024,
  getHighlighter: () => Promise.resolve(null),
  highlightCode: () => Promise.resolve(null),
  guessLangFromPath: () => 'text',
  guessPreviewLang: () => 'text',
}))
vi.mock('@/hooks/use-clipboard', () => ({
  useClipboard: () => ({ copy: vi.fn(), copied: false }),
}))

describe('chat image preview call sites', () => {
  it('opens a Read tool image through the shared full-screen preview host', () => {
    render(
      <ReadToolView
        input={JSON.stringify({ file_path: '/tmp/result.png' })}
        imageUrls={['data:image/png;base64,AAAA']}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '/tmp/result.png' }))

    expect(screen.getByRole('dialog', { name: '/tmp/result.png' })).toBeInTheDocument()
  })

  it('opens a tool badge image through the shared full-screen preview host', () => {
    render(
      <ToolUseBlockView
        block={{
          type: 'tool_use',
          id: 'tool-1',
          toolName: 'UnknownTool',
          input: '{}',
          isRunning: false,
          imageUrls: ['data:image/png;base64,BBBB'],
        }}
        expanded={false}
        onToggle={vi.fn()}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: '预览' }))

    expect(screen.getByRole('dialog', { name: '预览' })).toBeInTheDocument()
  })
})
