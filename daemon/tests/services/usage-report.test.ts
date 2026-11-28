import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { AgentRow } from '../../src/db/agents'
import type { SessionRow } from '../../src/db/sessions'
import type { TaskRow } from '../../src/db/tasks'
import { CcusageUnavailableError } from '../../src/services/ccusage-runner'
import { generateUsageReport, type UsageCommandRunner } from '../../src/services/usage-report'

const ZERO_TASK_FIELDS = {
  description: '',
  status: 'open' as const,
  agentIds: [],
  lastEventId: null,
  createdAt: 0,
  updatedAt: 0,
  closedAt: null,
  isRecurring: false,
  recurrenceRule: null,
  dtstart: null,
  lastTriggeredAt: null,
  recurringAgentIds: [],
  nextRunAt: null,
  workflowStage: 'discussing' as const,
  privilegedMode: false,
  pausedAgentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
  credentialIds: [],
  referencedRepoIds: [],
}

function task(id: number, title: string): TaskRow {
  return { id, repoId: id + 10000, title, ...ZERO_TASK_FIELDS }
}

function agent(id: number, runtimeType: string): AgentRow {
  return {
    id,
    name: `Agent ${id}`,
    computerId: 859458,
    providerId: null,
    builtinModel: '',
    description: '',
    runtimeType: runtimeType,
    order: null,
    createdAt: 0,
    updatedAt: 0,
  }
}

function session(overrides: Partial<SessionRow> & Pick<SessionRow, 'id'>): SessionRow {
  return {
    taskId: 1007,
    agentId: 478296,
    workdir: '/tmp/workdir',
    runtimeType: 'claude',
    runtimeSessionId: String(overrides.id),
    lastConsumedEventId: 0,
    createdAt: 0,
    endedAt: null,
    endedReason: null,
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
      sessionId: 'claude-native-1',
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
      sessionId: '22222222-2222-4222-8222-222222222222',
      sessionFile: 'rollout-2026-08-01T10-00-00-22222222-2222-4222-8222-222222222222',
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheCreationTokens: 0,
      totalTokens: 1050,
      models: {},
    },
    {
      sessionId: '33333333-3333-4333-8333-333333333333',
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
  it('reports a missing ccusage product as unavailable without hiding execution errors', async () => {
    const report = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      {
        runCommand: async (source) => {
          if (source === 'claude') throw new CcusageUnavailableError('ccusage is not installed')
          throw new Error('codex data is corrupt')
        },
        sessions: [],
        tasks: [],
        agents: [],
      },
    )

    expect(report.sources).toEqual([
      { source: 'claude', status: 'unavailable' },
      { source: 'codex', status: 'error', error: 'codex data is corrupt' },
    ])
  })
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
            id: 385697,
            taskId: 1003,
            agentId: 629805,
            runtimeSessionId: 'b31021d0-8a81-42d1-9455-5245ca02bf08',
          }),
          session({
            id: 548705,
            taskId: 1004,
            agentId: 110447,
            runtimeType: 'codex',
            runtimeSessionId: '019f5fa5-229c-7352-80d7-3a99aadd7bed',
          }),
        ],
        tasks: [task(1003, 'Claude real task'), task(1004, 'Codex real task')],
        agents: [agent(629805, 'claude'), agent(110447, 'codex')],
      },
    )

    expect(result.sources).toEqual([
      expect.objectContaining({ source: 'claude', status: 'ok' }),
      expect.objectContaining({ source: 'codex', status: 'ok' }),
    ])
    expect(result.taskUsage.map((row) => row.taskId).sort()).toEqual([1003, 1004])
    expect(result.attribution.matchedSessions).toBe(2)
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
        totals: expect.objectContaining({ cacheHitRate: 0.9 }),
        daily: [expect.objectContaining({ date: '2026-08-01', cacheHitRate: 0.9 })],
        models: [expect.objectContaining({ model: 'deepseek-v4-pro', cacheHitRate: 0.9 })],
      }),
      expect.objectContaining({
        source: 'codex',
        status: 'ok',
        totals: expect.objectContaining({ cacheHitRate: 0.8 }),
        models: [expect.objectContaining({ model: 'gpt-5.6-sol', cacheHitRate: 0.8 })],
      }),
    ])
  })

  it('attributes Claude session IDs and Codex rollout UUIDs to exact BeeCodeAI tasks', async () => {
    const report = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      {
        runCommand: successfulRunner(),
        sessions: [
          session({ id: 385697, runtimeSessionId: 'claude-native-1' }),
          session({
            id: 548705,
            taskId: 1008,
            agentId: 321596,
            runtimeType: 'codex',
            runtimeSessionId: '22222222-2222-4222-8222-222222222222',
          }),
        ],
        tasks: [task(1007, 'Claude task'), task(1008, 'Codex task')],
        agents: [agent(478296, 'claude'), agent(321596, 'codex')],
      },
    )

    expect(report.taskUsage).toEqual([
      expect.objectContaining({
        taskId: 1008,
        taskTitle: 'Codex task',
        agentId: 321596,
        runtimeType: 'codex',
        sessionCount: 1,
        totalTokens: 1050,
      }),
      expect.objectContaining({
        taskId: 1007,
        taskTitle: 'Claude task',
        agentId: 478296,
        runtimeType: 'claude',
        sessionCount: 1,
        totalTokens: 1020,
      }),
    ])
    expect(report.attribution).toEqual({
      matchedSessions: 2,
      totalSessions: 3,
      matchedTokens: 2070,
      totalSessionTokens: 2175,
      sessionTokenCoverage: 2070 / 2175,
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

  it('parses ccusage modelBreakdowns for additional runtimes and attributes by runtime id', async () => {
    const daily = {
      daily: [
        {
          date: '2026-08-01',
          inputTokens: 7,
          outputTokens: 3,
          cacheReadTokens: 10,
          cacheCreationTokens: 0,
          totalTokens: 20,
          modelBreakdowns: [
            {
              modelName: 'qwen-max',
              inputTokens: 7,
              outputTokens: 3,
              cacheReadTokens: 10,
              cacheCreationTokens: 0,
            },
          ],
        },
      ],
      totals: {
        inputTokens: 7,
        outputTokens: 3,
        cacheReadTokens: 10,
        cacheCreationTokens: 0,
        totalTokens: 20,
      },
    }
    const qwenSession = {
      sessions: [
        {
          sessionId: 'qwen-session-1',
          inputTokens: 7,
          outputTokens: 3,
          cacheReadTokens: 10,
          cacheCreationTokens: 0,
          totalTokens: 20,
        },
      ],
      totals: daily.totals,
    }
    const report = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: new Date('2026-08-02T04:00:00Z') },
      {
        sources: ['opencode', 'qwencode', 'kimicode'],
        runCommand: async (source, reportKind) => {
          if (source === 'qwencode') return reportKind === 'daily' ? daily : qwenSession
          return reportKind === 'daily'
            ? { daily: [], totals: null }
            : { sessions: [], totals: null }
        },
        sessions: [
          session({
            id: 42,
            runtimeType: 'qwencode',
            runtimeSessionId: 'qwen-session-1',
          }),
        ],
        tasks: [task(1007, 'Qwen task')],
        agents: [agent(478296, 'qwencode')],
      },
    )

    expect(report.sources).toHaveLength(3)
    expect(report.sources.find((source) => source.source === 'qwencode')).toEqual(
      expect.objectContaining({
        status: 'ok',
        models: [expect.objectContaining({ model: 'qwen-max', totalTokens: 20 })],
      }),
    )
    expect(report.taskUsage).toEqual([
      expect.objectContaining({ runtimeType: 'qwencode', totalTokens: 20 }),
    ])
  })

  it('strips the [pi] prefix ccusage adds to pi model names', async () => {
    const daily = {
      daily: [
        {
          date: '2026-11-21',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 50,
          cacheCreationTokens: 0,
          totalTokens: 170,
          modelBreakdowns: [
            {
              modelName: '[pi] glm-5.3-flash',
              inputTokens: 100,
              outputTokens: 20,
              cacheReadTokens: 50,
              cacheCreationTokens: 0,
            },
          ],
        },
      ],
      totals: {
        inputTokens: 100,
        outputTokens: 20,
        cacheReadTokens: 50,
        cacheCreationTokens: 0,
        totalTokens: 170,
      },
    }
    const piSession = {
      sessions: [
        {
          sessionId: 'pi-session-1',
          inputTokens: 100,
          outputTokens: 20,
          cacheReadTokens: 50,
          cacheCreationTokens: 0,
          totalTokens: 170,
        },
      ],
      totals: daily.totals,
    }
    const report = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: new Date('2026-11-27T12:00:00Z') },
      {
        sources: ['pi'],
        runCommand: async (_source, reportKind) => (reportKind === 'daily' ? daily : piSession),
        sessions: [],
        tasks: [],
        agents: [],
      },
    )

    expect(report.sources[0]).toEqual(
      expect.objectContaining({
        source: 'pi',
        status: 'ok',
        models: [expect.objectContaining({ model: 'glm-5.3-flash', totalTokens: 170 })],
      }),
    )
  })
})

function readFixture(name: string): Record<'daily' | 'session', unknown> {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/usage/${name}`, import.meta.url), 'utf8'),
  ) as Record<'daily' | 'session', unknown>
}
