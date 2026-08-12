import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { AgentRow } from '../../src/db/agents'
import type { SessionRow } from '../../src/db/sessions'
import type { TaskRow } from '../../src/db/tasks'
import { generateUsageReport, type UsageCommandRunner } from '../../src/services/usage-report'

const ZERO_TASK_FIELDS = {
  num: 1,
  description: '',
  status: 'open' as const,
  agent_ids: [],
  last_event_id: null,
  created_at: 0,
  updated_at: 0,
  closed_at: null,
  is_recurring: false,
  recurrence_rule: null,
  dtstart: null,
  last_triggered_at: null,
  recurring_agent_ids: [],
  next_run_at: null,
  workflow_stage: 'discussing' as const,
  privileged_mode: false,
  paused_agent_ids: [],
  executor_agent_id: null,
  reviewer_agent_id: null,
  credential_ids: [],
  referenced_repo_ids: [],
}

function task(id: string, title: string): TaskRow {
  return { id, repo_id: id.split('_')[0]!, title, ...ZERO_TASK_FIELDS }
}

function agent(id: string, runtimeType: string): AgentRow {
  return {
    id,
    display_name: id.toUpperCase(),
    provider_id: '',
    builtin_model: '',
    description: '',
    runtime_type: runtimeType,
    order: null,
    created_at: 0,
    updated_at: 0,
  }
}

function session(overrides: Partial<SessionRow> & Pick<SessionRow, 'id'>): SessionRow {
  return {
    task_id: 'repo_1',
    agent_id: 'claude-agent',
    workdir: '/tmp/workdir',
    runtime_type: 'claude',
    runtime_session_id: overrides.id,
    last_consumed_event_id: 0,
    created_at: 0,
    ended_at: null,
    ended_reason: null,
    ...overrides,
  }
}

const claudeDaily = {
  daily: [
    {
      date: '2026-08-01',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 900,
      cacheCreationTokens: 0,
      totalTokens: 1020,
      modelBreakdowns: [
        {
          modelName: 'deepseek-v4-pro',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 900,
          cacheCreationTokens: 0,
        },
      ],
    },
  ],
  totals: {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadTokens: 900,
    cacheCreationTokens: 0,
    totalTokens: 1020,
  },
}

const claudeSession = {
  sessions: [
    {
      sessionId: '11111111-1111-4111-8111-111111111111',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 900,
      cacheCreationTokens: 0,
      totalTokens: 1020,
    },
  ],
  totals: claudeDaily.totals,
}

const codexDaily = {
  daily: [
    {
      date: '2026-08-01',
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheCreationTokens: 0,
      totalTokens: 1050,
      models: {
        'gpt-5.6-sol': {
          inputTokens: 200,
          outputTokens: 50,
          cacheReadTokens: 800,
          cacheCreationTokens: 0,
          totalTokens: 1050,
          reasoningOutputTokens: 10,
          isFallback: false,
        },
      },
    },
  ],
  totals: {
    inputTokens: 200,
    outputTokens: 50,
    cacheReadTokens: 800,
    cacheCreationTokens: 0,
    totalTokens: 1050,
    reasoningOutputTokens: 10,
  },
}

const codexSession = {
  sessions: [
    {
      sessionId: '2026/08/01/rollout-2026-08-01T10-00-00-22222222-2222-4222-8222-222222222222',
      sessionFile: 'rollout-2026-08-01T10-00-00-22222222-2222-4222-8222-222222222222',
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheCreationTokens: 0,
      totalTokens: 1050,
      models: {},
    },
    {
      sessionId: '2026/08/01/rollout-2026-08-01T11-00-00-33333333-3333-4333-8333-333333333333',
      sessionFile: 'rollout-2026-08-01T11-00-00-33333333-3333-4333-8333-333333333333',
      inputTokens: 20,
      outputTokens: 5,
      cacheReadTokens: 80,
      cacheCreationTokens: 0,
      totalTokens: 105,
      models: {},
    },
  ],
  totals: {
    inputTokens: 220,
    outputTokens: 55,
    cacheReadTokens: 880,
    cacheCreationTokens: 0,
    totalTokens: 1155,
  },
}

function successfulRunner(): UsageCommandRunner {
  return vi.fn(async (source, report) => {
    if (source === 'claude' && report === 'daily') return claudeDaily
    if (source === 'claude' && report === 'session') return claudeSession
    if (source === 'codex' && report === 'daily') return codexDaily
    return codexSession
  })
}

describe('generateUsageReport', () => {
  it('parses real ccusage 20.0.19 output and joins real Claude/Codex session identifiers', async () => {
    const claude = readFixture('claude-20.0.19.json')
    const codex = readFixture('codex-20.0.19.json')
    const runCommand: UsageCommandRunner = async (source, report) =>
      (source === 'claude' ? claude : codex)[report]

    const result = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      {
        runCommand,
        sessions: [
          session({
            id: 'b31021d0-8a81-42d1-9455-5245ca02bf08',
            task_id: 'example-example-develop_106',
            agent_id: 'cckimi3',
            runtime_session_id: 'b31021d0-8a81-42d1-9455-5245ca02bf08',
          }),
          session({
            id: '4b70f084-98a7-435d-8d1d-bd4a0bc2417c',
            task_id: 'example-example-develop_76',
            agent_id: 'gpterra',
            runtime_type: 'codex',
            runtime_session_id: '019f5fa5-229c-7352-80d7-3a99aadd7bed',
          }),
        ],
        tasks: [
          task('example-example-develop_106', 'Claude real task'),
          task('example-example-develop_76', 'Codex real task'),
        ],
        agents: [agent('cckimi3', 'claude'), agent('gpterra', 'codex')],
      },
    )

    expect(result.sources).toEqual([
      expect.objectContaining({ source: 'claude', status: 'ok' }),
      expect.objectContaining({ source: 'codex', status: 'ok' }),
    ])
    expect(result.task_usage.map((row) => row.task_id).sort()).toEqual([
      'example-example-develop_106',
      'example-example-develop_76',
    ])
    expect(result.attribution.matched_sessions).toBe(2)
  })

  it('normalizes Claude and Codex daily/model data and computes input cache hit rate', async () => {
    const report = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      { runCommand: successfulRunner(), sessions: [], tasks: [], agents: [] },
    )

    expect(report.since).toBe('2026-07-27')
    expect(report.until).toBe('2026-08-02')
    expect(report.sources).toEqual([
      expect.objectContaining({
        source: 'claude',
        status: 'ok',
        totals: expect.objectContaining({ cache_hit_rate: 0.9 }),
        daily: [expect.objectContaining({ date: '2026-08-01', cache_hit_rate: 0.9 })],
        models: [expect.objectContaining({ model: 'deepseek-v4-pro', cache_hit_rate: 0.9 })],
      }),
      expect.objectContaining({
        source: 'codex',
        status: 'ok',
        totals: expect.objectContaining({ cache_hit_rate: 0.8 }),
        models: [expect.objectContaining({ model: 'gpt-5.6-sol', cache_hit_rate: 0.8 })],
      }),
    ])
  })

  it('attributes Claude session IDs and Codex rollout UUIDs to exact BeeCodeAI tasks', async () => {
    const report = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      {
        runCommand: successfulRunner(),
        sessions: [
          session({ id: '11111111-1111-4111-8111-111111111111' }),
          session({
            id: 'daemon-codex-session',
            task_id: 'repo_2',
            agent_id: 'codex-agent',
            runtime_type: 'codex',
            runtime_session_id: '22222222-2222-4222-8222-222222222222',
          }),
        ],
        tasks: [task('repo_1', 'Claude task'), task('repo_2', 'Codex task')],
        agents: [agent('claude-agent', 'claude'), agent('codex-agent', 'codex')],
      },
    )

    expect(report.task_usage).toEqual([
      expect.objectContaining({
        task_id: 'repo_2',
        task_title: 'Codex task',
        agent_id: 'codex-agent',
        runtime_type: 'codex',
        session_count: 1,
        total_tokens: 1050,
      }),
      expect.objectContaining({
        task_id: 'repo_1',
        task_title: 'Claude task',
        agent_id: 'claude-agent',
        runtime_type: 'claude',
        session_count: 1,
        total_tokens: 1020,
      }),
    ])
    expect(report.attribution).toEqual({
      matched_sessions: 2,
      total_sessions: 3,
      matched_tokens: 2070,
      total_session_tokens: 2175,
      session_token_coverage: 2070 / 2175,
    })
  })

  it('keeps the healthy source visible when the other source command fails', async () => {
    const runCommand: UsageCommandRunner = vi.fn(async (source, report) => {
      if (source === 'claude') throw new Error('Claude logs are unreadable')
      return report === 'daily' ? codexDaily : codexSession
    })

    const report = await generateUsageReport(
      { days: 14, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      { runCommand, sessions: [], tasks: [], agents: [] },
    )

    expect(report.sources[0]).toEqual({
      source: 'claude',
      status: 'error',
      error: 'Claude logs are unreadable',
    })
    expect(report.sources[1]).toEqual(expect.objectContaining({ source: 'codex', status: 'ok' }))
  })

  it('runs four source reports sequentially in a stable order', async () => {
    const calls: string[] = []
    const runCommand: UsageCommandRunner = async (source, report) => {
      calls.push(`${source}:${report}`)
      if (source === 'claude') return report === 'daily' ? claudeDaily : claudeSession
      return report === 'daily' ? codexDaily : codexSession
    }

    await generateUsageReport(
      { days: 30, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      { runCommand, sessions: [], tasks: [], agents: [] },
    )

    expect(calls).toEqual(['claude:daily', 'claude:session', 'codex:daily', 'codex:session'])
  })
})

function readFixture(name: string): Record<'daily' | 'session', unknown> {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/usage/${name}`, import.meta.url), 'utf8'),
  ) as Record<'daily' | 'session', unknown>
}
