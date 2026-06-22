import { describe, expect, it } from 'vitest'
import {
  createInitialSessionData,
  createInitialSMContext,
  createOrphanTurn,
  ensureAssistantResponse,
  getCurrentTurn,
  getOrCreateCurrentTurn,
  nextId,
} from '@/services/chat-state-machine/helpers.js'

describe('chat-state-machine/helpers', () => {
  describe('createInitialSessionData', () => {
    it('returns empty SessionData with all fields', () => {
      const session = createInitialSessionData('')
      expect(session.turns).toEqual([])
      expect(session.statusText).toBeNull()
      expect(session.suggestedPrompt).toBeNull()
      expect(session.pendingPermissions.size).toBe(0)
    })
  })

  describe('createInitialSMContext', () => {
    it('returns context with fresh maps and zero counter', () => {
      const ctx = createInitialSMContext()
      expect(ctx.activeBlockMap.size).toBe(0)
      expect(ctx.toolUseIdMap.size).toBe(0)
      expect(ctx.idCounter).toBe(0)
    })

    it('returns independent instances', () => {
      const a = createInitialSMContext()
      const b = createInitialSMContext()
      a.activeBlockMap.set(0, 'x')
      expect(b.activeBlockMap.size).toBe(0)
    })
  })

  describe('nextId', () => {
    it('returns unique incrementing ids with prefix', () => {
      const ctx = createInitialSMContext()
      const id1 = nextId(ctx, 'blk')
      const id2 = nextId(ctx, 'blk')
      expect(id1).not.toBe(id2)
      expect(id1).toMatch(/^blk-/)
      expect(id2).toMatch(/^blk-/)
      expect(ctx.idCounter).toBe(2)
    })
  })

  describe('getCurrentTurn', () => {
    it('returns undefined when no turns', () => {
      expect(getCurrentTurn(createInitialSessionData(''))).toBeUndefined()
    })

    it('returns the last turn', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const t1 = createOrphanTurn(session, ctx)
      const t2 = createOrphanTurn(session, ctx)
      void t1
      expect(getCurrentTurn(session)).toBe(t2)
    })
  })

  describe('createOrphanTurn', () => {
    it('pushes a turn with no userInput and unique id', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const turn = createOrphanTurn(session, ctx)
      expect(session.turns).toHaveLength(1)
      expect(turn.userInput).toBeUndefined()
      expect(turn.id).toMatch(/^turn-/)
      expect(typeof turn.createdAt).toBe('number')
    })
  })

  describe('ensureAssistantResponse', () => {
    it('creates assistantResponse when absent', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const turn = createOrphanTurn(session, ctx)
      const resp = ensureAssistantResponse(turn, session, ctx)
      expect(resp.blocks).toEqual([])
      expect(resp.status).toBe('streaming')
      expect(turn.assistantResponse).toBe(resp)
    })

    it('returns existing assistantResponse without replacing', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const turn = createOrphanTurn(session, ctx)
      const first = ensureAssistantResponse(turn, session, ctx)
      first.blocks.push({ type: 'text', id: 'b1', content: 'hi' })
      const second = ensureAssistantResponse(turn, session, ctx)
      expect(second).toBe(first)
      expect(second.blocks).toHaveLength(1)
    })
  })

  describe('getOrCreateCurrentTurn', () => {
    it('returns existing current turn', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const turn = createOrphanTurn(session, ctx)
      expect(getOrCreateCurrentTurn(session, ctx)).toBe(turn)
      expect(session.turns).toHaveLength(1)
    })

    it('creates an orphan turn when none exists', () => {
      const session = createInitialSessionData('')
      const ctx = createInitialSMContext()
      const turn = getOrCreateCurrentTurn(session, ctx)
      expect(session.turns).toHaveLength(1)
      expect(turn.userInput).toBeUndefined()
    })
  })
})
