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

    it('shows the pi path', () => {
      const summary = getToolSummary('Read', '{"path": "./tmp/proposal-v10.md"}')
      expect(summary).toBe('./tmp/proposal-v10.md')
    })
  })

  describe('Write', () => {
    it('shows path with line count', () => {
      const summary = getToolSummary(
        'Write',
        '{"file_path": "/src/app.ts", "content": "line1\\nline2\\nline3"}',
      )
      expect(summary).toContain('app.ts')
      expect(summary).toContain('写入 3 行')
    })

    it('shows single line correctly', () => {
      const summary = getToolSummary('Write', '{"file_path": "/src/app.ts", "content": "single"}')
      expect(summary).toContain('写入 1 行')
    })

    it('shows the pi path with line count', () => {
      const summary = getToolSummary('Write', '{"path": "/src/app.ts", "content": "line1\\nline2"}')
      expect(summary).toContain('app.ts')
      expect(summary).toContain('写入 2 行')
    })
  })

  describe('codemode', () => {
    it('uses the first non-empty script line as the title', () => {
      const summary = getToolSummary(
        'codemode',
        JSON.stringify({ code: '\nconst r = await tools.bash({ command: "ls" })\ntext(r.output)' }),
      )
      expect(summary).toBe('const r = await tools.bash({ command: "ls" })')
    })

    it('truncates a long script line instead of folding it', () => {
      const summary = getToolSummary(
        'codemode',
        JSON.stringify({ code: `const value = "${'x'.repeat(80)}"` }),
      )
      expect(summary.endsWith('...')).toBe(true)
      expect(summary.length).toBeLessThanOrEqual(53)
    })
  })

  describe('Edit', () => {
    it('shows path with edit line count', () => {
      const summary = getToolSummary('Edit', '{"file_path": "/src/app.ts", "old_string": "a\\nb"}')
      expect(summary).toContain('app.ts')
      expect(summary).toContain('编辑 2 行')
    })

    it('shows single line edit correctly', () => {
      const summary = getToolSummary('Edit', '{"file_path": "/src/app.ts", "old_string": "a"}')
      expect(summary).toContain('编辑 1 行')
    })

    it('shows a pi edit with path and line count', () => {
      const summary = getToolSummary(
        'Edit',
        '{"path": "/src/app.ts", "edits": [{"oldText": "a", "newText": "b"}]}',
      )
      expect(summary).toContain('app.ts')
      expect(summary).toContain('编辑 1 行')
    })

    it('counts lines across multiple pi edits', () => {
      const summary = getToolSummary(
        'Edit',
        '{"path": "/src/app.ts", "edits": [{"oldText": "a", "newText": "b"}, {"oldText": "c", "newText": "d"}]}',
      )
      expect(summary).toContain('app.ts')
      expect(summary).toContain('编辑 2 行')
    })
  })

  describe('Bash', () => {
    it('shows the command', () => {
      const summary = getToolSummary('Bash', '{"command": "ls -la /path/"}')
      expect(summary).toBe('ls -la /path/')
    })
  })

  describe('run_code', () => {
    it('uses the tool-provided description as the title', () => {
      const summary = getToolSummary(
        'run_code',
        '{"code":"return 1","description":"Count TODO markers"}',
      )
      expect(summary).toBe('Count TODO markers')
    })

    it('falls back to the first non-empty code line', () => {
      const summary = getToolSummary(
        'run_code',
        JSON.stringify({ code: '\n\nconsole.log(1)\nreturn 2' }),
      )
      expect(summary).toBe('console.log(1)')
    })

    it('falls back to the tool name when code is empty', () => {
      expect(getToolSummary('run_code', '{"code":"   "}')).toBe('run_code')
    })

    it('truncates long descriptions', () => {
      const long = 'x'.repeat(80)
      const summary = getToolSummary('run_code', JSON.stringify({ code: '', description: long }))
      expect(summary.length).toBe(53)
      expect(summary.endsWith('...')).toBe(true)
    })
  })
})
