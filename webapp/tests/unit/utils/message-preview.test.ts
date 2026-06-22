import { describe, expect, it } from 'vitest'
import { createInitialAgentCoreData } from '@/services/chat-agent-data.js'
import type { ContentBlock } from '@/types/chat'
import { derivePreview, getLastBlockPreview, isSystemInternalText } from '@/utils/message-preview'

// ---------------------------------------------------------------------------
// isSystemInternalText
// ---------------------------------------------------------------------------

describe('isSystemInternalText', () => {
  it('returns true for XML tag content', () => {
    expect(isSystemInternalText('<command-name>/context</command-name>')).toBe(true)
    expect(isSystemInternalText('<foo>bar</foo>')).toBe(true)
    expect(isSystemInternalText('  <xml-tag>content</xml-tag>  ')).toBe(true)
  })

  it('returns true for XML with leading whitespace', () => {
    expect(isSystemInternalText('   \n  <system>message</system>')).toBe(true)
  })

  it('returns false for normal text', () => {
    expect(isSystemInternalText('hello world')).toBe(false)
    expect(isSystemInternalText('text with <tag> inside')).toBe(false)
    expect(isSystemInternalText('API Error: 400')).toBe(false)
  })

  it('returns false for empty string', () => {
    expect(isSystemInternalText('')).toBe(false)
    expect(isSystemInternalText('   ')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// getLastBlockPreview
// ---------------------------------------------------------------------------

describe('getLastBlockPreview', () => {
  // text block
  describe('text block', () => {
    it('returns normal text content', () => {
      const blocks: ContentBlock[] = [{ type: 'text', id: '1', content: 'hello world' }]
      expect(getLastBlockPreview(blocks)).toBe('hello world')
    })

    it('trims whitespace', () => {
      const blocks: ContentBlock[] = [{ type: 'text', id: '1', content: '  hello  ' }]
      expect(getLastBlockPreview(blocks)).toBe('hello')
    })

    it('skips empty text and continues to earlier blocks', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: '' },
        { type: 'text', id: '2', content: 'real content' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('real content')
    })

    it('skips whitespace-only text', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: '   \n\t  ' },
        { type: 'text', id: '2', content: 'actual' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('actual')
    })

    it('skips XML tag system messages and continues', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: '<command-name>/context</command-name>' },
        { type: 'text', id: '2', content: 'user visible message' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('user visible message')
    })

    it('returns empty string if all text blocks are XML tags', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: '<command-name>/context</command-name>' },
        { type: 'text', id: '2', content: '<foo>bar</foo>' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('')
    })

    it('converts error marker to friendly message', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: '*[错误: error_max_turns]*' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('发生错误')
    })

    it('converts session expired error marker to friendly message', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: '*[会话已失效，请刷新会话]*' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('发生错误')
    })

    it('converts error marker even when earlier blocks exist', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: 'previous message' },
        { type: 'text', id: '2', content: '*[错误: some_error]*' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('发生错误')
    })
  })

  // tool_use block
  describe('tool_use block', () => {
    it('returns tool summary for Bash', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'tool_use',
          id: '1',
          toolName: 'Bash',
          input: '{"command": "ls -la"}',
          isRunning: false,
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('ls -la')
    })

    it('returns tool summary for Read', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'tool_use',
          id: '1',
          toolName: 'Read',
          input: '{"file_path": "/src/app.tsx"}',
          isRunning: false,
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('/src/app.tsx')
    })

    it('returns tool summary for unknown tool', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'tool_use',
          id: '1',
          toolName: 'CustomTool',
          input: '{"key": "val"}',
          isRunning: false,
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('CustomTool: {"key": "val"}')
    })
  })

  // subagent block
  describe('subagent block', () => {
    it('returns description if available', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'subagent',
          id: '1',
          toolUseId: 't1',
          description: '搜索代码库',
          status: 'running',
          blocks: [],
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('搜索代码库')
    })

    it('returns fallback when no description', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'subagent',
          id: '1',
          toolUseId: 't1',
          description: '',
          status: 'running',
          blocks: [],
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('[子代理]')
    })
  })

  // permission block
  describe('permission block', () => {
    it('returns displayName', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'permission',
          id: '1',
          toolName: 'Bash',
          displayName: '执行命令',
          input: '',
          status: 'pending',
          toolUseID: 't1',
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('执行命令')
    })

    it('falls back to description', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'permission',
          id: '1',
          toolName: 'Bash',
          description: '允许执行 bash',
          input: '',
          status: 'pending',
          toolUseID: 't1',
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('允许执行 bash')
    })

    it('falls back to default', () => {
      const blocks: ContentBlock[] = [
        {
          type: 'permission',
          id: '1',
          toolName: 'Bash',
          input: '',
          status: 'pending',
          toolUseID: 't1',
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('权限请求')
    })
  })

  // plan block
  describe('plan block', () => {
    it('returns truncated plan text', () => {
      const blocks: ContentBlock[] = [
        { type: 'plan', id: '1', plan: '1. 搜索文件\n2. 修改代码\n3. 测试', status: 'pending' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('1. 搜索文件 2. 修改代码 3. 测试')
    })

    it('returns fallback for empty plan', () => {
      const blocks: ContentBlock[] = [{ type: 'plan', id: '1', plan: '', status: 'pending' }]
      expect(getLastBlockPreview(blocks)).toBe('执行计划')
    })
  })

  // ask_user_question block
  describe('ask_user_question block', () => {
    it('returns fixed label', () => {
      const blocks: ContentBlock[] = [
        { type: 'ask_user_question', id: '1', questions: [], answers: {}, status: 'pending' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('Agent 提问')
    })
  })

  // elicitation block
  describe('elicitation block', () => {
    it('returns fixed label', () => {
      const blocks: ContentBlock[] = [
        { type: 'elicitation', id: '1', request: {}, status: 'pending' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('追问')
    })
  })

  // thinking and event blocks (skipped)
  describe('thinking block', () => {
    it('skips thinking and continues to earlier blocks', () => {
      const blocks: ContentBlock[] = [
        { type: 'thinking', id: '1', content: 'thinking process...' },
        { type: 'text', id: '2', content: 'actual response' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('actual response')
    })

    it('returns empty if only thinking blocks', () => {
      const blocks: ContentBlock[] = [{ type: 'thinking', id: '1', content: 'thinking...' }]
      expect(getLastBlockPreview(blocks)).toBe('')
    })
  })

  describe('event block', () => {
    it('skips event and continues to earlier blocks', () => {
      const blocks: ContentBlock[] = [
        { type: 'event', id: '1', content: '压缩上下文' },
        { type: 'text', id: '2', content: 'user message' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('user message')
    })
  })

  // mixed blocks
  describe('mixed blocks', () => {
    it('prioritizes later blocks', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: 'first' },
        { type: 'text', id: '2', content: 'second' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('second')
    })

    it('skips XML text and uses earlier normal text', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: 'normal message' },
        { type: 'text', id: '2', content: '<command-name>foo</command-name>' },
      ]
      expect(getLastBlockPreview(blocks)).toBe('normal message')
    })

    it('uses tool_use when it is the last block', () => {
      const blocks: ContentBlock[] = [
        { type: 'text', id: '1', content: 'analysis done' },
        {
          type: 'tool_use',
          id: '2',
          toolName: 'Bash',
          input: '{"command": "npm test"}',
          isRunning: false,
        },
      ]
      expect(getLastBlockPreview(blocks)).toBe('npm test')
    })
  })

  // empty
  describe('empty blocks', () => {
    it('returns empty string for empty array', () => {
      expect(getLastBlockPreview([])).toBe('')
    })
  })
})

// ---------------------------------------------------------------------------
// derivePreview
// ---------------------------------------------------------------------------

describe('derivePreview', () => {
  it('returns empty for undefined data', () => {
    const result = derivePreview(undefined)
    expect(result.preview).toBe('')
    expect(result.lastModified).toBeUndefined()
    expect(result.hasSession).toBe(false)
  })

  it('uses firstPrompt when no assistant response', () => {
    const data = createInitialAgentCoreData()
    data.sessionData.turns = [
      {
        id: 't1',
        userInput: { id: 'u1', text: 'hello', timestamp: 1000 },
        createdAt: 1000,
      },
    ]
    const result = derivePreview(data)
    expect(result.preview).toBe('hello')
    expect(result.hasSession).toBe(true)
  })

  it('uses last assistant response preview when available', () => {
    const data = createInitialAgentCoreData()
    data.sessionData.sessionId = 's1'
    data.sessionData.turns = [
      {
        id: 't1',
        userInput: { id: 'u1', text: 'hello', timestamp: 1000 },
        assistantResponse: {
          id: 'a1',
          blocks: [{ type: 'text', id: 'b1', content: 'assistant reply' }],
          status: 'complete',
          startedAt: 1000,
          completedAt: 2000,
        },
        createdAt: 1000,
      },
    ]
    const result = derivePreview(data)
    expect(result.preview).toBe('assistant reply')
    expect(result.lastModified).toBe(2000)
    expect(result.hasSession).toBe(true)
  })

  it('filters XML system message in last assistant response', () => {
    const data = createInitialAgentCoreData()
    data.sessionData.sessionId = 's1'
    data.sessionData.turns = [
      {
        id: 't1',
        userInput: { id: 'u1', text: 'check this', timestamp: 1000 },
        assistantResponse: {
          id: 'a1',
          blocks: [{ type: 'text', id: 'b1', content: '<command-name>/context</command-name>' }],
          status: 'complete',
          startedAt: 1000,
          completedAt: 2000,
        },
        createdAt: 1000,
      },
    ]
    const result = derivePreview(data)
    expect(result.preview).toBe('check this')
  })
})
