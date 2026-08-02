/**
 * recurring-settings 校验逻辑单测
 *
 * 新接口：state.draft 用 RRuleDraft 承载（替代了旧的 presetKind/time/weekdays）
 */

import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RECURRING_STATE,
  getExecutableAgents,
  type RecurringFormState,
  validateRecurringState,
} from '@/components/tasks/recurring-settings.js'
import type { AgentConfig } from '@/services/agent-store.js'

describe('validateRecurringState', () => {
  it('不重复时无错误', () => {
    const state: RecurringFormState = { ...DEFAULT_RECURRING_STATE, isRecurring: false }
    expect(validateRecurringState(state)).toBeNull()
  })

  it('重复任务但未选 Agent → 错误', () => {
    const state: RecurringFormState = {
      ...DEFAULT_RECURRING_STATE,
      isRecurring: true,
      recurringAgentId: null,
    }
    expect(validateRecurringState(state)).toBe('请选择默认执行 Agent')
  })

  it('手动触发 + 已选 Agent → 无错误', () => {
    const state: RecurringFormState = {
      ...DEFAULT_RECURRING_STATE,
      isRecurring: true,
      triggerMode: 'manual',
      draft: { kind: 'manual' },
      recurringAgentId: 'agent-1',
    }
    expect(validateRecurringState(state)).toBeNull()
  })

  it('定时触发（hourly）+ 已选 Agent → 无错误', () => {
    const state: RecurringFormState = {
      ...DEFAULT_RECURRING_STATE,
      isRecurring: true,
      triggerMode: 'scheduled',
      draft: {
        kind: 'hourly',
        interval: 1,
        end: { kind: 'never' },
      },
      recurringAgentId: 'agent-1',
    }
    expect(validateRecurringState(state)).toBeNull()
  })

  it('定时触发 weekly 但无星期 → 旧版接口已不再校验（交由 RRuleBuilder 自身校验）', () => {
    // 新设计：RRuleBuilder 内部用 validateDraft 校验 draft，
    // RecurringSettings.validateRecurringState 只校验 Agent。
    // weekly + 空 weekdays 的 draft 不会在这里被拒绝。
    const state: RecurringFormState = {
      ...DEFAULT_RECURRING_STATE,
      isRecurring: true,
      triggerMode: 'scheduled',
      draft: {
        kind: 'weekly',
        interval: 1,
        weekdays: [],
        time: { hour: 9, minute: 0 },
        end: { kind: 'never' },
      },
      recurringAgentId: 'agent-1',
    }
    expect(validateRecurringState(state)).toBeNull()
  })
})

describe('DEFAULT_RECURRING_STATE', () => {
  it('默认不重复、manual、无 Agent', () => {
    expect(DEFAULT_RECURRING_STATE).toEqual({
      isRecurring: false,
      triggerMode: 'manual',
      draft: { kind: 'manual' },
      recurringAgentId: null,
    })
  })
})

describe('getExecutableAgents', () => {
  it('keeps local Agents and excludes external message recipients', () => {
    const base = {
      providerId: '',
      builtinModel: '',
      description: '',
      runtimeType: 'claude',
      messageDeliveryScript: null,
      order: null,
      createdAt: 0,
      updatedAt: 0,
    }
    const agents: AgentConfig[] = [
      { ...base, id: 'local', messageDeliveryMode: null },
      {
        ...base,
        id: 'external',
        runtimeType: '',
        messageDeliveryMode: 'external',
        messageDeliveryScript: 'await fetch("https://example.com")',
      },
    ]

    expect(getExecutableAgents(agents).map((agent) => agent.id)).toEqual(['local'])
  })
})
