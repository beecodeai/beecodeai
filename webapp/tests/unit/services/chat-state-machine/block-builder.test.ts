import { describe, expect, it } from 'vitest'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import {
  buildContentBlock,
  buildStreamStartBlock,
} from '@/services/chat-state-machine/block-builder.js'
import type { TextBlock, ThinkingBlock, ToolUseBlock } from '@/types/chat.js'

describe('chat-state-machine/block-builder', () => {
  describe('buildContentBlock (complete blocks)', () => {
    it('builds a text block', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const block = buildContentBlock({ type: 'text', text: 'hello' }, session, ctx) as TextBlock
      expect(block.type).toBe('text')
      expect(block.content).toBe('hello')
      expect(block.id).toMatch(/^blk-/)
    })

    it('builds a thinking block', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const block = buildContentBlock(
        { type: 'thinking', thinking: 'hmm' },
        session,
        ctx,
      ) as ThinkingBlock
      expect(block.type).toBe('thinking')
      expect(block.content).toBe('hmm')
    })

    it('builds a tool_use block with serialized input and registers toolUseId map', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const block = buildContentBlock(
        { type: 'tool_use', id: 'toolu_1', name: 'bash', input: { cmd: 'ls' } },
        session,
        ctx,
      ) as ToolUseBlock
      expect(block.type).toBe('tool_use')
      expect(block.toolName).toBe('bash')
      expect(block.toolUseId).toBe('toolu_1')
      expect(block.isRunning).toBe(true)
      expect(JSON.parse(block.input)).toEqual({ cmd: 'ls' })
      expect(ctx.toolUseIdMap.get('toolu_1')).toBe(block.id)
    })

    it('returns null for unknown block type', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      expect(buildContentBlock({ type: 'image', source: {} }, session, ctx)).toBeNull()
    })

    it('does not consume an idCounter slot when the block type is unknown', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const before = ctx.idCounter
      buildContentBlock({ type: 'image', source: {} }, session, ctx)
      // unknown type must not waste an ID — the next valid block claims id-(before+1)
      expect(ctx.idCounter).toBe(before)
      const next = buildContentBlock({ type: 'text', text: 'ok' }, session, ctx)
      expect(next?.id).toBe(`blk-${before + 1}`)
    })
  })

  describe('buildStreamStartBlock (initial streaming blocks)', () => {
    it('builds an empty text block', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const block = buildStreamStartBlock({ type: 'text', text: '' }, session, ctx) as TextBlock
      expect(block.type).toBe('text')
      expect(block.content).toBe('')
    })

    it('builds a tool_use block with empty input and registers toolUseId map', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const block = buildStreamStartBlock(
        { type: 'tool_use', id: 'toolu_2', name: 'edit' },
        session,
        ctx,
      ) as ToolUseBlock
      expect(block.type).toBe('tool_use')
      expect(block.toolName).toBe('edit')
      expect(block.input).toBe('')
      expect(block.isRunning).toBe(true)
      expect(ctx.toolUseIdMap.get('toolu_2')).toBe(block.id)
    })

    it('returns null for unknown block type', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      expect(buildStreamStartBlock({ type: 'redacted_thinking' }, session, ctx)).toBeNull()
    })

    it('does not consume an idCounter slot when the block type is unknown', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const before = ctx.idCounter
      buildStreamStartBlock({ type: 'redacted_thinking' }, session, ctx)
      expect(ctx.idCounter).toBe(before)
    })
  })
})
