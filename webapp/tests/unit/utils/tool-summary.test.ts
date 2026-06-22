import { describe, expect, it } from 'vitest'
import { getToolSummary } from '@/utils/tool-summary'

describe('getToolSummary', () => {
  describe('Read', () => {
    it('shows truncated path with filename', () => {
      const summary = getToolSummary(
        'Read',
        '{"file_path": "/home/user/projects/my-app/src/components/chat/chat-message-item.tsx"}',
      )
      expect(summary).toContain('chat-message-item.tsx')
      expect(summary).toContain('...')
    })

    it('shows full path when short enough', () => {
      const summary = getToolSummary('Read', '{"file_path": "/src/app.ts"}')
      expect(summary).toBe('/src/app.ts')
    })
  })

  describe('Write', () => {
    it('shows path with line count', () => {
      const summary = getToolSummary(
        'Write',
        '{"file_path": "/src/app.ts", "content": "line1\\nline2\\nline3"}',
      )
      expect(summary).toContain('app.ts')
      expect(summary).toContain('write 3')
    })

    it('shows single line correctly', () => {
      const summary = getToolSummary('Write', '{"file_path": "/src/app.ts", "content": "single"}')
      expect(summary).toContain('write 1')
    })
  })

  describe('Edit', () => {
    it('shows path with edit line count', () => {
      const summary = getToolSummary('Edit', '{"file_path": "/src/app.ts", "old_string": "a\\nb"}')
      expect(summary).toContain('app.ts')
      expect(summary).toContain('edit 2')
    })

    it('shows single line edit correctly', () => {
      const summary = getToolSummary('Edit', '{"file_path": "/src/app.ts", "old_string": "a"}')
      expect(summary).toContain('edit 1')
    })
  })

  describe('Bash', () => {
    it('shows the command', () => {
      const summary = getToolSummary('Bash', '{"command": "ls -la /path/"}')
      expect(summary).toBe('ls -la /path/')
    })
  })
})
