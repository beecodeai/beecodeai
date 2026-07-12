import { describe, expect, it } from 'vitest'
import { createInitialAgentCoreData } from '@/services/chat-agent-data.js'
import type { ContentBlock } from '@/types/chat'
import { derivePreview, getLastBlockPreview, isSystemInternalText } from '@/utils/message-preview'

describe('isSystemInternalText', () => {
  it('returns true for XML tag content', () => {
    expect(isSystemInternalText('<command-name>/context</command-name>')).toBe(true)
  })
  it('returns false for normal text', () => {
    expect(isSystemInternalText('hello world')).toBe(false)
  })
  it('returns false for empty string', () => {
    expect(isSystemInternalText('')).toBe(false)
  })
})

describe('getLastBlockPreview', () => {
  it('returns text block content', () => {
    const blocks: ContentBlock[] = [{ type: 'text', id: '1', content: 'hello' }]
    expect(getLastBlockPreview(blocks)).toBe('hello')
  })
  it('returns tool_use summary', () => {
    const blocks: ContentBlock[] = [
      { type: 'tool_use', id: '1', toolName: 'Bash', input: '{"command":"ls"}', isRunning: true },
    ]
    const preview = getLastBlockPreview(blocks)
    expect(preview.length).toBeGreaterThan(0)
  })
  it('returns subagent description', () => {
    const blocks: ContentBlock[] = [
      {
        type: 'subagent',
        id: '1',
        toolUseId: 'x',
        description: 'researcher',
        status: 'running',
        blocks: [],
      },
    ]
    expect(getLastBlockPreview(blocks)).toBe('researcher')
  })
  it('returns user_message preview', () => {
    const blocks: ContentBlock[] = [
      { type: 'user_message', id: '1', content: 'a long message here', source: 'daemon' },
    ]
    expect(getLastBlockPreview(blocks)).toContain('a long message')
  })
  it('skips system blocks and returns empty', () => {
    const blocks: ContentBlock[] = [{ type: 'system', id: '1', variant: 'info', headline: 'test' }]
    expect(getLastBlockPreview(blocks)).toBe('')
  })
  it('returns empty for empty blocks', () => {
    expect(getLastBlockPreview([])).toBe('')
  })
})

describe('derivePreview', () => {
  it('returns first daemon user_message as preview', () => {
    const data = createInitialAgentCoreData()
    data.sessionData.sessionId = 's1'
    data.sessionData.blocks = [
      { type: 'user_message', id: '1', content: 'hello world', source: 'daemon' },
    ]
    const result = derivePreview(data)
    expect(result.preview).toBe('hello world')
    expect(result.hasSession).toBe(true)
  })

  it('returns empty for no blocks', () => {
    const result = derivePreview(undefined)
    expect(result.preview).toBe('')
    expect(result.hasSession).toBe(false)
  })
})
