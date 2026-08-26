import { describe, expect, it } from 'vitest'
import {
  buildAgentChanges,
  isImportableEventType,
  isUnknownEventType,
  mapEndedReason,
  mapRepoType,
  mapWorkflowEventStage,
  normalizeEventAuthor,
  resolveWorkflowStage,
} from '../../scripts/v5/import-mapping.js'

describe('isImportableEventType', () => {
  it('accepts the eight canonical event types', () => {
    for (const type of [
      'comment',
      'agents_updated',
      'tasks_linked',
      'task_closed',
      'task_created',
      'workflow_action',
      'task_triggered',
      'task_reopened',
    ])
      expect(isImportableEventType(type)).toBe(true)
  })

  it('drops only the explicitly approved stage_changed type', () => {
    expect(isImportableEventType('stage_changed')).toBe(false)
  })

  it('reports every other non-canonical type as unknown (never silently dropped)', () => {
    expect(isUnknownEventType('title_changed')).toBe(true)
    expect(isUnknownEventType('')).toBe(true)
    expect(isUnknownEventType('comment')).toBe(false)
    expect(isUnknownEventType('stage_changed')).toBe(false)
  })
})

describe('normalizeEventAuthor', () => {
  it('blanks human author identity (v6 requires NULL for human/system)', () => {
    expect(normalizeEventAuthor('human', 'boss', 'beecodeai_1', 't1')).toEqual({
      authorId: null,
      authorTaskId: null,
    })
    expect(normalizeEventAuthor('human', '', null, 't1')).toEqual({
      authorId: null,
      authorTaskId: null,
    })
    expect(normalizeEventAuthor('system', '', null, 't1')).toEqual({
      authorId: null,
      authorTaskId: null,
    })
  })

  it('keeps agent identity and falls back to the event task when authorTaskId is missing', () => {
    expect(normalizeEventAuthor('agent', 'glm52', 'beecodeai_100', 't1')).toEqual({
      authorId: 'glm52',
      authorTaskId: 'beecodeai_100',
    })
    expect(normalizeEventAuthor('agent', 'glm52', null, 'beecodeai_100')).toEqual({
      authorId: 'glm52',
      authorTaskId: 'beecodeai_100',
    })
    expect(normalizeEventAuthor('agent', 'glm52', '', 'beecodeai_100')).toEqual({
      authorId: 'glm52',
      authorTaskId: 'beecodeai_100',
    })
  })

  it('rejects agent events without an author id instead of guessing', () => {
    expect(() => normalizeEventAuthor('agent', '', null, 't1')).toThrow()
  })

  it('rejects unknown author types instead of coercing', () => {
    expect(() => normalizeEventAuthor('daemon', 'x', null, 't1')).toThrow()
  })
})

describe('buildAgentChanges', () => {
  it('renames snake_case changes_json keys to camelCase', () => {
    const changes = buildAgentChanges(
      '[{"action":"pause_agent","agent_id":"example","from_status":"active","to_status":"paused"}]',
      null,
      null,
      null,
    )
    expect(JSON.parse(changes)).toEqual([
      { action: 'pause_agent', agentId: 'example', fromStatus: 'active', toStatus: 'paused' },
    ])
  })

  it('renames assign_role keys including to_agent_id and from_agent_id', () => {
    const changes = buildAgentChanges(
      '[{"action":"assign_role","role":"executor","from_agent_id":null,"to_agent_id":"code1"}]',
      null,
      null,
      null,
    )
    expect(JSON.parse(changes)).toEqual([
      { action: 'assign_role', role: 'executor', fromAgentId: null, toAgentId: 'code1' },
    ])
  })

  it('prefers changes_json over legacy added/removed columns', () => {
    const changes = buildAgentChanges(
      '[{"action":"assign_agent","agent_id":"a1"}]',
      '["a2"]',
      null,
      null,
    )
    expect(JSON.parse(changes)).toEqual([{ action: 'assign_agent', agentId: 'a1' }])
  })

  it('synthesizes changes from legacy added/removed/paused columns', () => {
    const changes = JSON.parse(buildAgentChanges(null, '["a1","a2"]', '["b1"]', '["c1"]')) as Array<
      Record<string, unknown>
    >
    expect(changes).toContainEqual({ action: 'assign_agent', agentId: 'a1' })
    expect(changes).toContainEqual({ action: 'assign_agent', agentId: 'a2' })
    expect(changes).toContainEqual({
      action: 'remove_agent',
      agentId: 'b1',
      fromStatus: 'active',
    })
    expect(changes).toContainEqual({
      action: 'pause_agent',
      agentId: 'c1',
      fromStatus: 'active',
      toStatus: 'paused',
    })
    expect(changes).toHaveLength(4)
  })

  it('returns an empty array when no change columns are set', () => {
    expect(buildAgentChanges(null, null, null, null)).toBe('[]')
    expect(buildAgentChanges(null, '[]', '[]', '[]')).toBe('[]')
  })

  it('throws on invalid changes_json instead of dropping it silently', () => {
    expect(() => buildAgentChanges('{"action":', null, null, null)).toThrow()
  })
})

describe('resolveWorkflowStage', () => {
  it('maps the removed proposed stage to discussing', () => {
    expect(resolveWorkflowStage('proposed', 'done', 'open')).toBe('discussing')
    expect(resolveWorkflowStage(null, 'proposed', 'open')).toBe('discussing')
  })

  it('falls back to legacy stage', () => {
    expect(resolveWorkflowStage(null, 'developing', 'open')).toBe('developing')
    expect(resolveWorkflowStage(null, 'reviewing', 'closed')).toBe('reviewing')
  })

  it('derives from status when both stage columns are empty', () => {
    expect(resolveWorkflowStage(null, null, 'closed')).toBe('done')
    expect(resolveWorkflowStage(null, null, 'open')).toBe('discussing')
  })

  it('rejects stage values outside the v6 enum', () => {
    expect(() => resolveWorkflowStage('dev-done', null, 'open')).toThrow()
    expect(() => resolveWorkflowStage(null, 'dsreview', 'open')).toThrow()
    expect(() => resolveWorkflowStage(null, null, 'draft')).toThrow()
  })
})

describe('mapWorkflowEventStage', () => {
  it('maps proposed but rejects unknown event stages', () => {
    expect(mapWorkflowEventStage('proposed')).toBe('discussing')
    expect(mapWorkflowEventStage('reviewing')).toBe('reviewing')
    expect(mapWorkflowEventStage(null)).toBeNull()
    expect(() => mapWorkflowEventStage('unknown')).toThrow('Unmappable workflow event stage')
  })
})

describe('mapRepoType', () => {
  it('maps v5 test repo to v6 systemTest', () => {
    expect(mapRepoType('test')).toBe('systemTest')
  })

  it('passes git and local_path through', () => {
    expect(mapRepoType('git')).toBe('git')
    expect(mapRepoType('local_path')).toBe('local_path')
  })

  it('rejects unknown repo types', () => {
    expect(() => mapRepoType('svn')).toThrow()
  })
})

describe('mapEndedReason', () => {
  it('maps v5 abandoned to v6 abandon', () => {
    expect(mapEndedReason('abandoned')).toBe('abandon')
  })

  it('returns null when there is no reason', () => {
    expect(mapEndedReason(null)).toBeNull()
    expect(mapEndedReason('')).toBeNull()
  })

  it('passes through v6-native reasons unchanged', () => {
    expect(mapEndedReason('close')).toBe('close')
    expect(mapEndedReason('task_lifecycle')).toBe('task_lifecycle')
  })

  it('maps v5 closed to v6 close', () => {
    expect(mapEndedReason('closed')).toBe('close')
  })

  it('maps v5 failed to v6 abandon (failure fact lives in lastStatus)', () => {
    expect(mapEndedReason('failed')).toBe('abandon')
  })

  it('rejects unknown reasons instead of guessing', () => {
    expect(() => mapEndedReason('killed')).toThrow()
  })
})
