/**
 * session-status.ts 单元测试 — deriveSessionStatus 防御层
 *
 * 验证：
 *  - entry 存在 + ended_at=null → 返回 entry.status
 *  - entry 存在(opening/preparing) + ended_at 已设 → 返回 'ended'（防御层）
 *  - entry 不存在 + ended_at 已设 → 'ended'
 *  - entry 不存在 + ended_at=null → 'failed'
 */

import { describe, expect, it } from 'vitest'
import type { SessionRow } from '../../src/db/sessions'
import { deriveSessionStatus } from '../../src/services/session-status'
import type { SessionRegistry } from '../../src/session/registry'

function makeRegistry(entry: { status: string } | null): SessionRegistry {
  const map = new Map()
  if (entry) {
    map.set('s1', { status: entry.status })
  }
  return {
    get: (id: string) => map.get(id) ?? undefined,
  } as unknown as SessionRegistry
}

function makeDbSession(overrides: Partial<SessionRow> = {}): SessionRow {
  return {
    id: 's1',
    task_id: 't1',
    agent_id: 'a1',
    workdir: '/tmp/w',
    runtime_type: 'opencode',
    runtime_session_id: null,
    last_consumed_event_id: 0,
    created_at: 1000,
    ended_at: null,
    ...overrides,
  }
}

describe('deriveSessionStatus', () => {
  // ── 正常路径 ──

  it('entry 存在 + ended_at=null → 返回 entry.status (idle)', () => {
    const registry = makeRegistry({ status: 'idle' })
    const dbSession = makeDbSession({ ended_at: null })
    expect(deriveSessionStatus(registry, dbSession)).toBe('idle')
  })

  it('entry 存在 + ended_at=null → 返回 entry.status (turn-running)', () => {
    const registry = makeRegistry({ status: 'turn-running' })
    const dbSession = makeDbSession({ ended_at: null })
    expect(deriveSessionStatus(registry, dbSession)).toBe('turn-running')
  })

  it('entry 不存在 + ended_at 已设 → ended', () => {
    const registry = makeRegistry(null)
    const dbSession = makeDbSession({ ended_at: 1234 })
    expect(deriveSessionStatus(registry, dbSession)).toBe('ended')
  })

  it('entry 不存在 + ended_reason=failed → failed', () => {
    const registry = makeRegistry(null)
    const dbSession = makeDbSession({ ended_at: 1234, ended_reason: 'failed' })
    expect(deriveSessionStatus(registry, dbSession)).toBe('failed')
  })

  it('entry 不存在 + ended_at=null → failed', () => {
    const registry = makeRegistry(null)
    const dbSession = makeDbSession({ ended_at: null })
    expect(deriveSessionStatus(registry, dbSession)).toBe('failed')
  })

  // ── 防御层：僵尸 entry (opening/preparing) + ended_at 已设 → ended ──

  it('防御层：entry.status=opening + ended_at 已设 → ended（僵尸 entry 被覆盖）', () => {
    const registry = makeRegistry({ status: 'opening' })
    const dbSession = makeDbSession({ ended_at: 1234 })
    // 旧逻辑返回 'opening'（entry 优先），新逻辑检测到僵尸 → 返回 'ended'
    expect(deriveSessionStatus(registry, dbSession)).toBe('ended')
  })

  it('防御层：entry.status=preparing + ended_at 已设 → ended（僵尸 entry 被覆盖）', () => {
    const registry = makeRegistry({ status: 'preparing' })
    const dbSession = makeDbSession({ ended_at: 1234 })
    expect(deriveSessionStatus(registry, dbSession)).toBe('ended')
  })

  // ── 防御层不误伤正常状态 ──

  it('正常：entry.status=idle + ended_at 已设 → idle（非僵尸过渡态，不触发防御层）', () => {
    const registry = makeRegistry({ status: 'idle' })
    const dbSession = makeDbSession({ ended_at: 1234 })
    // idle 状态 entry + ended_at 表示 session 正在关闭中（close 设 closing → 删 entry）
    // 若 entry 还在且状态为 idle，以 entry 为准（防御层不覆盖）
    expect(deriveSessionStatus(registry, dbSession)).toBe('idle')
  })

  it('正常：entry.status=turn-running + ended_at 已设 → turn-running', () => {
    const registry = makeRegistry({ status: 'turn-running' })
    const dbSession = makeDbSession({ ended_at: 1234 })
    expect(deriveSessionStatus(registry, dbSession)).toBe('turn-running')
  })

  it('正常：entry.status=closing + ended_at=null → closing', () => {
    const registry = makeRegistry({ status: 'closing' })
    const dbSession = makeDbSession({ ended_at: null })
    expect(deriveSessionStatus(registry, dbSession)).toBe('closing')
  })
})
