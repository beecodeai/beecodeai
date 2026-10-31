import { describe, expect, it } from 'vitest'
import { createInitialSessionData, createInitialSMContext } from '@/services/chat-agent-data.js'
import { findToolUseBlock } from '@/services/chat-state-machine/helpers.js'

describe('chat-state-machine/helpers', () => {
  describe('createInitialSessionData', () => {
    it('returns empty SessionData with blocks array', () => {
      const session = createInitialSessionData('')
      expect(session.blocks).toEqual([])
      expect(session.eventLog).toEqual([])
      expect(session.loading).toBe(true)
      expect(session.compactionCount).toBe(0)
    })
  })

  describe('createInitialSMContext', () => {
    it('returns context with fresh maps and zero counter', () => {
      const ctx = createInitialSMContext()
      expect(ctx.toolUseIdMap.size).toBe(0)
      expect(ctx.subagentMap.size).toBe(0)
    })

    it('returns independent instances', () => {
      const a = createInitialSMContext()
      const b = createInitialSMContext()
      a.toolUseIdMap.set('x', 'y')
      expect(b.toolUseIdMap.size).toBe(0)
    })
  })

  describe('findToolUseBlock', () => {
    it('finds matching tool_use by toolUseId', () => {
      const blocks = [
        { type: 'text' as const, id: '1', content: '' },
        {
          type: 'tool_use' as const,
          id: '2',
          toolUseId: 'call_123',
          toolName: 'Bash',
          input: '',
          isRunning: true,
        },
      ]
      expect(findToolUseBlock(blocks, 'call_123')).toBe(blocks[1])
    })

    it('returns undefined when not found', () => {
      expect(findToolUseBlock([], 'call_123')).toBeUndefined()
    })
  })
})
