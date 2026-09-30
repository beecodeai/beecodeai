import { chmodSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  createDeepSeekHarnessUsageCollector,
  type DeepSeekHarnessShardRunner,
  DeepSeekHarnessUsageUnavailableError,
  scanDeepSeekHarnessFiles,
} from '../../src/services/deepseekharness-usage'
import { startOfDayEpochMs } from '../../src/services/usage-date'
import { generateUsageReport } from '../../src/services/usage-report'

const NOW = new Date('2026-09-16T04:00:00.000Z') // 2026-09-16 12:00 Asia/Shanghai
const RANGE = { since: '2026-09-10', until: '2026-09-16', timezone: 'Asia/Shanghai' }
const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-usage-'))
  roots.push(root)
  return root
}

function sessionHeader(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: 'session',
    version: 3,
    id,
    createdAt: NOW.getTime(),
    cwd: '/tmp/workdir',
    isSeeded: false,
    delegationDepth: 0,
    ...extra,
  }
}

function assistantMessage(
  seq: number,
  time: number,
  usage: Record<string, unknown>,
  model = 'deepseek-v4-flash',
): Record<string, unknown> {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { usage, message: { source: { provider: 'deepseek-official', model } } },
  }
}

/** 逐行分帧后拼接，钉住「多帧 zstd 必须整体解压」这一行为。 */
function writeSession(
  root: string,
  sessionId: string,
  events: Record<string, unknown>[],
  options: { mtime?: Date; fileName?: string; bytes?: Buffer } = {},
): string {
  const directory = join(root, `--cwd-${sessionId.slice(0, 4)}--`, sessionId)
  mkdirSync(directory, { recursive: true })
  const file = join(directory, options.fileName ?? 'session.v3.jsonl.zstd')
  const bytes =
    options.bytes ??
    Buffer.concat(
      events.map((event) => zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`))),
    )
  writeFileSync(file, bytes)
  const mtime = options.mtime ?? NOW
  utimesSync(file, mtime, mtime)
  return file
}

const inlineShard: DeepSeekHarnessShardRunner = (request) =>
  Promise.resolve(scanDeepSeekHarnessFiles(request))

describe('deepseekharness usage collector', () => {
  it('aggregates per-day totals, calls, reasoning and models across multi-frame logs', async () => {
    const root = makeRoot()
    writeSession(root, 'session-a', [
      sessionHeader('session-a'),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 100,
        outputTokens: 20,
        totalTokens: 1020,
        cacheReadTokens: 900,
        reasoningTokens: 5,
      }),
      assistantMessage(
        2,
        Date.parse('2026-09-15T11:00:00+08:00'),
        {
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 115,
          cacheReadTokens: 100,
        },
        'mimo-v2.5-pro',
      ),
      assistantMessage(3, Date.parse('2026-09-16T09:00:00+08:00'), {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
      }),
    ])

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.report.status).toBe('ok')
    if (result.report.status !== 'ok') throw new Error('expected ok')

    expect(result.report.callCount).toBe(3)
    expect(result.report.totals).toMatchObject({
      inputTokens: 111,
      outputTokens: 27,
      cacheReadTokens: 1000,
      cacheCreationTokens: 0,
      totalTokens: 1138,
      reasoningTokens: 5,
    })
    expect(result.report.daily).toEqual([
      expect.objectContaining({ date: '2026-09-15', totalTokens: 1135, callCount: 2 }),
      expect.objectContaining({ date: '2026-09-16', totalTokens: 3, callCount: 1 }),
    ])
    expect(result.report.models.map((model) => model.model)).toEqual([
      'deepseek-v4-flash',
      'mimo-v2.5-pro',
    ])
    expect(result.sessions).toEqual([
      expect.objectContaining({
        source: 'deepseekharness',
        sessionId: 'session-a',
        totalTokens: 1138,
      }),
    ])
    expect(result.warnings).toEqual([])
  })

  it('parses legacy v0 session logs stored as session.jsonl.zstd', async () => {
    const root = makeRoot()
    writeSession(
      root,
      'legacy-session',
      [
        sessionHeader('legacy-session', { version: 0 }),
        assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
          inputTokens: 5,
          outputTokens: 6,
          totalTokens: 11,
        }),
      ],
      { fileName: 'session.jsonl.zstd' },
    )

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.warnings).toEqual([])
    expect(result.sessions).toEqual([
      expect.objectContaining({ sessionId: 'legacy-session', totalTokens: 11 }),
    ])
  })

  it('covers mixed versions and counts a v3+v4 directory once', async () => {
    const root = makeRoot()
    const time = Date.parse('2026-09-15T10:00:00+08:00')
    writeSession(
      root,
      'legacy-v0',
      [
        sessionHeader('legacy-v0', { version: 0 }),
        assistantMessage(1, time, { inputTokens: 5, outputTokens: 6, totalTokens: 11 }),
      ],
      { fileName: 'session.jsonl.zstd' },
    )
    writeSession(root, 'only-v3', [
      sessionHeader('only-v3', { version: 3 }),
      assistantMessage(1, time, { inputTokens: 1, outputTokens: 2, totalTokens: 3 }),
    ])
    writeSession(
      root,
      'migrated',
      [
        sessionHeader('migrated', { version: 3 }),
        assistantMessage(1, time, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }),
      ],
      { fileName: 'session.v3.jsonl.zstd' },
    )
    writeSession(
      root,
      'migrated',
      [
        sessionHeader('migrated', { version: 4 }),
        assistantMessage(1, time, { inputTokens: 10, outputTokens: 0, totalTokens: 10 }),
        assistantMessage(2, time, { inputTokens: 20, outputTokens: 0, totalTokens: 20 }),
      ],
      { fileName: 'session.v4.jsonl.zstd' },
    )

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    const totals = Object.fromEntries(
      result.sessions.map((session) => [session.sessionId, session.totalTokens]),
    )
    expect(totals).toMatchObject({ 'legacy-v0': 11, 'only-v3': 3, migrated: 30 })
  })

  it('ignores the inherited prefix up to the last inherited marker (v4)', async () => {
    const root = makeRoot()
    const time = Date.parse('2026-09-15T10:00:00+08:00')
    writeSession(
      root,
      'seeded-v4',
      [
        sessionHeader('seeded-v4', {
          version: 4,
          isSeeded: true,
          parentSession: 'parent-id',
          delegationDepth: 1,
        }),
        { type: 'session/end-seed', seq: 0, time, data: {} },
        assistantMessage(1, time, { inputTokens: 100, outputTokens: 0, totalTokens: 100 }),
        { type: 'session/end-seed', seq: 2, time, data: { inherited: true } },
        assistantMessage(4, time, { inputTokens: 5, outputTokens: 0, totalTokens: 5 }),
      ],
      { fileName: 'session.v4.jsonl.zstd' },
    )

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.warnings).toEqual([])
    expect(result.sessions).toEqual([
      expect.objectContaining({ sessionId: 'seeded-v4', totalTokens: 5 }),
    ])
  })

  it('ignores the seeded prefix of a fork child when seedLength is present', async () => {
    const root = makeRoot()
    writeSession(root, 'fork-child', [
      sessionHeader('fork-child', { parentSession: 'parent-id', seedLength: 2 }),
      assistantMessage(0, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 1000,
        outputTokens: 1000,
        totalTokens: 2000,
      }),
      assistantMessage(1, Date.parse('2026-09-15T10:01:00+08:00'), {
        inputTokens: 1000,
        outputTokens: 1000,
        totalTokens: 2000,
      }),
      assistantMessage(2, Date.parse('2026-09-15T10:02:00+08:00'), {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
      }),
    ])

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.sessions).toEqual([
      expect.objectContaining({ sessionId: 'fork-child', totalTokens: 3 }),
    ])
    expect(result.warnings).toEqual([])
  })

  it('does not warn on a self-contained fork child that lacks seedLength', async () => {
    const root = makeRoot()
    // 本版本的 fork 子会话日志自包含：有 parentSession、isSeeded 为 false、没有 seedLength。
    writeSession(root, 'self-contained-child', [
      sessionHeader('self-contained-child', { parentSession: 'parent-id', isSeeded: false }),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
      }),
    ])

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.warnings).toEqual([])
    expect(result.sessions).toEqual([
      expect.objectContaining({ sessionId: 'self-contained-child', totalTokens: 30 }),
    ])
  })

  it('surfaces an unreadable session directory as a warning', async () => {
    const root = makeRoot()
    writeSession(root, 'readable', [
      sessionHeader('readable'),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      }),
    ])
    const blocked = join(root, '--cwd-block--', 'blocked')
    mkdirSync(blocked, { recursive: true })
    chmodSync(blocked, 0o000)

    try {
      const collector = createDeepSeekHarnessUsageCollector({
        sessionsRoot: root,
        shardRunner: inlineShard,
      })
      const result = await collector(RANGE)
      expect(result.warnings.join('\n')).toContain('无法解析的会话日志')
    } finally {
      chmodSync(blocked, 0o700)
    }
  })

  it('does not warn for interrupted messages that lack usage', async () => {
    const root = makeRoot()
    writeSession(root, 'interrupted', [
      sessionHeader('interrupted'),
      {
        type: 'assistant/message',
        seq: 1,
        time: Date.parse('2026-09-15T10:00:00+08:00'),
        data: { interrupted: true, message: { source: { model: 'deepseek-v4-flash' } } },
      },
      assistantMessage(2, Date.parse('2026-09-15T10:01:00+08:00'), {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      }),
    ])

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.warnings).toEqual([])
    expect(result.sessions).toEqual([
      expect.objectContaining({ sessionId: 'interrupted', totalTokens: 2 }),
    ])
  })

  it('warns for a non-interrupted message that lacks usage', async () => {
    const root = makeRoot()
    writeSession(root, 'missing-usage', [
      sessionHeader('missing-usage'),
      {
        type: 'assistant/message',
        seq: 1,
        time: Date.parse('2026-09-15T10:00:00+08:00'),
        data: { message: { source: { model: 'deepseek-v4-flash' } } },
      },
    ])

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.warnings.join('\n')).toContain('缺少 usage')
    expect(result.sessions).toEqual([])
  })

  it('degrades to warnings instead of failing on broken logs', async () => {
    const root = makeRoot()
    writeSession(root, 'session-good', [
      sessionHeader('session-good'),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      }),
    ])
    writeSession(root, 'session-unreadable', [], {
      bytes: Buffer.from('not a zstd frame'),
    })
    writeSession(root, 'session-no-usage', [
      sessionHeader('session-no-usage'),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      }),
      {
        type: 'assistant/message',
        seq: 2,
        time: Date.parse('2026-09-15T10:01:00+08:00'),
        data: {},
      },
    ])
    writeSession(root, 'session-identity', [
      sessionHeader('another-id'),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 2,
      }),
    ])
    writeSession(root, 'session-broken-total', [
      sessionHeader('session-broken-total'),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 1,
        outputTokens: 1,
        totalTokens: 999,
      }),
    ])
    writeSession(root, 'session-unknown-version', [
      sessionHeader('session-unknown-version', { version: 9 }),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 2,
        outputTokens: 2,
        totalTokens: 4,
      }),
    ])
    writeSession(root, 'session-seeded', [
      sessionHeader('session-seeded', { parentSession: 'parent-id', isSeeded: true }),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 3,
        outputTokens: 3,
        totalTokens: 6,
      }),
    ])

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.report.status).toBe('ok')
    const warningText = result.warnings.join('\n')
    expect(warningText).toContain('无法解析的会话日志')
    expect(warningText).toContain('缺少 usage')
    expect(warningText).toContain('未知版本')
    expect(warningText).toContain('totalTokens 与 input+cacheRead+output 不一致')
    expect(warningText).toContain('缺少 seedLength')
    // 有可解析 usage 的会话都保留；身份不符与坏帧不计入。
    expect(result.sessions.map((session) => session.sessionId).sort()).toEqual([
      'session-broken-total',
      'session-good',
      'session-no-usage',
      'session-seeded',
      'session-unknown-version',
    ])
  })

  it('reports unavailable when the sessions directory does not exist', async () => {
    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: join(tmpdir(), 'dsh-usage-missing-directory'),
      shardRunner: inlineShard,
    })
    await expect(collector(RANGE)).rejects.toBeInstanceOf(DeepSeekHarnessUsageUnavailableError)
  })

  it('skips files whose last write predates the window', async () => {
    const root = makeRoot()
    writeSession(
      root,
      'session-old',
      [
        sessionHeader('session-old'),
        assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
          inputTokens: 100,
          outputTokens: 100,
          totalTokens: 200,
        }),
      ],
      { mtime: new Date('2026-09-01T00:00:00.000Z') },
    )

    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })
    const result = await collector(RANGE)
    expect(result.sessions).toEqual([])
    if (result.report.status !== 'ok') throw new Error('expected ok')
    expect(result.report.callCount).toBe(0)
  })

  it('merges sharded results and falls back to serial when a shard fails', async () => {
    const root = makeRoot()
    for (const id of ['session-1', 'session-2', 'session-3']) {
      writeSession(root, id, [
        sessionHeader(id),
        assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 2,
        }),
      ])
    }

    const serial = await createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
      shardFileThreshold: 99,
    })(RANGE)
    const sharded = await createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
      shardFileThreshold: 1,
    })(RANGE)
    expect(sharded.report).toEqual(serial.report)

    const failing = await createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: () => Promise.reject(new Error('boom')),
      shardFileThreshold: 1,
    })(RANGE)
    expect(failing.report).toEqual(serial.report)
    expect(failing.warnings.join('\n')).toContain('分片扫描失败，已回退串行')
  })

  it('attributes deepseekharness sessions to their checkpoint', async () => {
    const root = makeRoot()
    writeSession(root, 'dsh-session', [
      sessionHeader('dsh-session'),
      assistantMessage(1, Date.parse('2026-09-15T10:00:00+08:00'), {
        inputTokens: 10,
        outputTokens: 20,
        totalTokens: 30,
      }),
    ])
    const collector = createDeepSeekHarnessUsageCollector({
      sessionsRoot: root,
      shardRunner: inlineShard,
    })

    const report = await generateUsageReport(
      { days: 7, timezone: 'Asia/Shanghai', now: NOW },
      {
        runCommand: () => Promise.reject(new Error('ccusage must not be called for DSH')),
        nativeCollectors: { deepseekharness: collector },
        sources: ['deepseekharness'],
        sessions: [
          {
            id: 1,
            runtimeSessionId: 'dsh-session',
            taskId: 43432,
            agentId: 80,
            runtimeType: 'deepseekharness',
          },
        ],
        tasks: [{ id: 43432, title: 'DSH 用量统计' }],
        agents: [{ id: 80, name: 'DSH' }],
      },
    )

    expect(report.sources).toEqual([
      expect.objectContaining({ source: 'deepseekharness', status: 'ok' }),
    ])
    expect(report.taskUsage).toEqual([
      expect.objectContaining({
        taskId: 43432,
        taskTitle: 'DSH 用量统计',
        runtimeType: 'deepseekharness',
        totalTokens: 30,
      }),
    ])
    expect(report.attribution.sessionTokenCoverage).toBe(1)
    expect(report.warnings).toEqual([])
  })
})

describe('usage-date window boundary', () => {
  it('computes local midnight in the requested timezone', () => {
    expect(startOfDayEpochMs('2026-09-15', 'Asia/Shanghai')).toBe(
      Date.parse('2026-09-15T00:00:00+08:00'),
    )
    expect(startOfDayEpochMs('2026-03-08', 'America/New_York')).toBe(
      Date.parse('2026-03-08T00:00:00-05:00'),
    )
  })
})
