import { describe, expect, it } from 'vitest'
import {
  AgentMemoryReinforceRecordSchema,
  AgentMemoryStateSchema,
} from '../../src/schemas/wire-outbound/memories'

const item = {
  id: 1,
  scope: 'agent' as const,
  memoryPoolId: 1,
  repoId: null,
  name: '稳定配置优先使用统一入口',
  content: '稳定认知',
  maintainedBy: 'agent' as const,
  createdTaskId: 1,
  createdAgentId: 1,
  lastUsedTaskId: 1,
  usedTaskCount: 1,
  lastActivatedAt: 1,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  status: 'active' as const,
  rank: 1,
  contentTokens: 3,
  reinforceNotes: [{ taskId: 1, note: '用于确认稳定配置', agentId: 1, createdAt: 2 }],
}

describe('AgentMemoryStateSchema', () => {
  it('accepts the token-based wire contract', () => {
    expect(
      AgentMemoryStateSchema.parse({
        effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 3 } },
        items: [item],
      }),
    ).toMatchObject({
      effectiveContexts: { agent: { capacityTokens: 16_000, usedTokens: 3 } },
      items: [{ contentTokens: 3 }],
    })
  })

  it('rejects the removed chars fields', () => {
    expect(() =>
      AgentMemoryStateSchema.parse({
        effectiveContexts: { agent: { capacityChars: 8_000, usedChars: 3 } },
        items: [{ ...item, contentTokens: undefined, contentChars: 4 }],
      }),
    ).toThrow()
  })

  it('accepts the canonical single reinforce record', () => {
    expect(
      AgentMemoryReinforceRecordSchema.parse({
        memoryId: 1,
        taskId: 2,
        agentId: 3,
        note: '用于确认稳定配置',
        createdAt: 4,
      }),
    ).toEqual({
      memoryId: 1,
      taskId: 2,
      agentId: 3,
      note: '用于确认稳定配置',
      createdAt: 4,
    })
  })
})
