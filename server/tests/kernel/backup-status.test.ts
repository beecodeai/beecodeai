import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BACKUP_DRILL_STALE_AFTER_MS,
  BACKUP_NOT_RUN_AFTER_MS,
  readBackupStatus,
} from '../../src/backup-status.js'

const roots: string[] = []
function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'backup-status-'))
  roots.push(dir)
  return dir
}
afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop() as string, { recursive: true, force: true })
})

const NOW = Date.parse('2026-10-06T12:00:00Z')

function compact(iso: string): string {
  return iso.replaceAll('-', '').replaceAll(':', '')
}

interface RunOptions {
  kind?: string
  finished?: boolean
  finishedAt?: string
  result?: string
  errorCode?: string
  errorMessage?: string
  durationMs?: number
  phase?: string
  phaseAt?: string
  recoveryDurationMs?: number
  schema?: number
}

function writeRun(dir: string, iso: string, opts: RunOptions = {}): string {
  const kind = opts.kind ?? 'backup'
  const month = iso.slice(0, 7)
  const out = join(dir, month)
  mkdirSync(out, { recursive: true })
  const runId = compact(iso) + '-abc123'
  const lines: Record<string, unknown>[] = []
  const schema = opts.schema ?? 1
  lines.push({ schema, event: 'run_started', deployment: 'prod', kind, runId, occurredAt: iso })
  if (opts.phase !== undefined || opts.phaseAt !== undefined) {
    lines.push({
      schema,
      event: 'run_phase',
      deployment: 'prod',
      kind,
      runId,
      occurredAt: opts.phaseAt ?? iso,
      phase: opts.phase ?? 'db_dump',
    })
  }
  if (opts.finished !== false) {
    const finished: Record<string, unknown> = {
      schema,
      event: 'run_finished',
      deployment: 'prod',
      kind,
      runId,
      occurredAt: opts.finishedAt ?? iso,
      result: opts.result ?? 'success',
      errorCode: opts.errorCode ?? '',
      errorMessage: opts.errorMessage ?? '',
      durationMs: opts.durationMs ?? 600000,
      dbDumpBytes: 1,
      attachmentsBytes: 2,
      giteaBytes: 4,
      repoTotalBytes: 3,
      dataSnapshotId: 'abc',
      serverBuildId: 'build',
    }
    if (opts.recoveryDurationMs !== undefined) finished.recoveryDurationMs = opts.recoveryDurationMs
    lines.push(finished)
  }
  const name = runId + '.jsonl'
  writeFileSync(join(out, name), lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
  return month + '/' + name
}

function writeRaw(dir: string, name: string, content: string): void {
  const month = name.slice(0, 7)
  mkdirSync(join(dir, month), { recursive: true })
  writeFileSync(join(dir, month, name.slice(month.length + 1)), content)
}

function writeEnabled(dir: string, enabledAt: string): void {
  writeFileSync(
    join(dir, 'enabled.json'),
    JSON.stringify({ schema: 1, enabled: true, deployment: 'prod', enabledAt }),
  )
}

describe('readBackupStatus', () => {
  it('reports unavailable when the dir is null or missing', () => {
    expect(readBackupStatus(null, {}, NOW).available).toBe(false)
    expect(readBackupStatus(join(tmpdir(), 'no-such-dir-backup-status'), {}, NOW).available).toBe(
      false,
    )
  })

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'reports unavailable when the status dir exists but is not readable',
    () => {
      const dir = makeDir()
      writeEnabled(dir, '2026-09-01T00:00:00Z')
      chmodSync(dir, 0o000)
      try {
        const status = readBackupStatus(dir, {}, NOW)
        expect(status.available).toBe(false)
        expect(status.configured).toBe(false)
      } finally {
        chmodSync(dir, 0o755)
      }
    },
  )

  it('reports unconfigured for an empty dir', () => {
    const status = readBackupStatus(makeDir(), {}, NOW)
    expect(status.available).toBe(true)
    expect(status.configured).toBe(false)
    expect(status.alert.active).toBe(false)
    expect(status.running).toBeNull()
    expect(status.interrupted).toBeNull()
  })

  it('treats missing enabled.json as unconfigured even when records exist', () => {
    const dir = makeDir()
    writeRun(dir, '2026-10-06T02:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.configured).toBe(false)
    expect(status.alert.active).toBe(false)
    expect(status.history).toHaveLength(1)
  })

  it('has no alert right after enabling (grace)', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-10-06T11:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.configured).toBe(true)
    expect(status.enabledAt).toBe('2026-10-06T11:00:00Z')
    expect(status.alert.active).toBe(false)
  })

  it('alerts not_run when enabled beyond the threshold with no success', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-10-05T05:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'not_run',
      text: '已开启超过 24 小时，仍没有成功备份',
    })
  })

  it('treats an unparseable enabledAt as not_run rather than normal', () => {
    const dir = makeDir()
    writeFileSync(
      join(dir, 'enabled.json'),
      JSON.stringify({ schema: 1, enabled: true, enabledAt: 'not-a-date' }),
    )
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.enabledAt).toBeNull()
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'not_run',
      text: '自动备份已开启，但还没有成功备份记录',
    })
  })

  it('is normal for a recent successful backup', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-30T00:00:00Z')
    writeRun(dir, '2026-10-06T02:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestBackup?.result).toBe('success')
    expect(status.latestBackup?.giteaBytes).toBe(4)
    expect(status.latestSuccess?.result).toBe('success')
    expect(status.alert).toMatchObject({ active: false, reason: null })
  })

  it('prioritises failure over not_run and shows the engine errorMessage', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-04T02:00:00Z', {
      result: 'failure',
      errorCode: 'dump_failed',
      errorMessage: '数据库导出失败：连接超时',
    })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'failure',
      text: '备份失败：数据库导出失败：连接超时',
    })
  })

  it('alerts not_run when the last success is older than the threshold', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-05T05:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'not_run',
      text: '超过 24 小时没有成功备份',
    })
  })

  it('does not let skipped mask not_run', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-06T02:00:00Z', { result: 'skipped', errorCode: 'locked' })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestBackup).toBeNull()
    expect(status.latestSuccess).toBeNull()
    expect(status.alert).toMatchObject({ active: true, reason: 'not_run' })
    expect(status.history.find((run) => run.errorCode === 'locked')?.resultText).toBe('已跳过')
  })

  it('skips malformed files, bad lines and mismatched schema', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRaw(dir, '20261006T010000Z-aaaaaa.jsonl', '{not json\n')
    writeRaw(dir, '20261006T013000Z-bbbbbb.jsonl', JSON.stringify({ foo: 'bar' }) + '\n')
    writeRaw(dir, '20261006T014000Z-cccccc.jsonl', '{"schema":2,"event":"run_started"}\n')
    writeRun(dir, '2026-10-06T03:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.history).toHaveLength(1)
    expect(status.latestSuccess?.finishedAt).toBe('2026-10-06T03:00:00Z')
  })

  it('ignores unknown fields without throwing', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-06T02:00:00Z')
    writeRaw(
      dir,
      '20261006T040000Z-dddddd.jsonl',
      JSON.stringify({
        schema: 1,
        event: 'run_started',
        deployment: 'prod',
        kind: 'backup',
        runId: '20261006T040000Z-dddddd',
        occurredAt: '2026-10-06T04:00:00Z',
        futureField: { nested: true },
      }) + '\n',
    )
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.history).toHaveLength(1)
  })

  it('reports a running run from the newest unfinished file', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-10-01T00:00:00Z')
    writeRun(dir, '2026-10-06T11:59:00Z', {
      finished: false,
      phase: 'db_dump',
      phaseAt: '2026-10-06T11:59:30Z',
    })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.running?.resultText).toBe('进行中')
    expect(status.running?.phase).toBe('db_dump')
    expect(status.interrupted).toBeNull()
  })

  it('reports interrupted only when the newest run is stale', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-10-01T00:00:00Z')
    writeRun(dir, '2026-10-06T05:00:00Z', { finished: false, phase: 'restore' })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.running).toBeNull()
    expect(status.interrupted?.resultText).toBe('未完成')
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'interrupted',
      text: '上次备份未完成',
    })
  })

  it('ignores an older dangling run once a newer run finished (B1)', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-10-01T00:00:00Z')
    writeRun(dir, '2026-10-06T05:00:00Z', { finished: false, phase: 'restore' })
    writeRun(dir, '2026-10-06T08:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.running).toBeNull()
    expect(status.interrupted).toBeNull()
    expect(status.latestSuccess?.finishedAt).toBe('2026-10-06T08:00:00Z')
  })

  it('reads drill recoveryDurationMs and keeps run results', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-05T02:00:00Z')
    writeRun(dir, '2026-10-05T04:00:00Z', { kind: 'drill', recoveryDurationMs: 360000 })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestDrill?.recoveryDurationMs).toBe(360000)
    expect(status.latestDrill?.resultText).toBe('成功')
    expect(status.latestSuccessDrill?.finishedAt).toBe('2026-10-05T04:00:00Z')
  })

  it('alerts drill_stale when the last successful drill is older than the threshold', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-06T02:00:00Z')
    writeRun(dir, '2026-09-27T04:00:00Z', { kind: 'drill', recoveryDurationMs: 360000 })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestSuccessDrill?.finishedAt).toBe('2026-09-27T04:00:00Z')
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'drill_stale',
      text: '超过 8 天没有成功恢复演练',
      happenedAt: '2026-09-27T04:00:00Z',
    })
  })

  it('alerts drill_stale from the enable time when no drill ever succeeded', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-06T02:00:00Z')
    writeRun(dir, '2026-10-04T04:00:00Z', {
      kind: 'drill',
      result: 'skipped',
      errorCode: 'locked',
    })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestDrill?.result).toBe('skipped')
    expect(status.latestSuccessDrill).toBeNull()
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'drill_stale',
      text: '已开启超过 8 天，仍没有成功恢复演练',
      happenedAt: '2026-09-01T00:00:00Z',
    })
  })

  it('does not alert drill_stale within the threshold', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-06T02:00:00Z')
    writeRun(dir, '2026-10-05T04:00:00Z', { kind: 'drill' })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestSuccessDrill?.finishedAt).toBe('2026-10-05T04:00:00Z')
    expect(status.alert).toMatchObject({ active: false, reason: null })
  })

  it('keeps not_run ahead of drill_stale', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-04T02:00:00Z')
    writeRun(dir, '2026-09-27T04:00:00Z', { kind: 'drill' })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.alert).toMatchObject({ active: true, reason: 'not_run' })
  })

  it('exposes the drill-stale threshold', () => {
    expect(BACKUP_DRILL_STALE_AFTER_MS).toBe(8 * 24 * 60 * 60 * 1000)
  })

  it('paginates history with a stable position cursor and rejects invalid cursors', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    for (let day = 1; day <= 25; day += 1) {
      const dd = String(day).padStart(2, '0')
      writeRun(dir, '2026-09-' + dd + 'T02:00:00Z')
    }
    const first = readBackupStatus(dir, {}, NOW)
    expect(first.history).toHaveLength(20)
    expect(first.nextCursor).not.toBeNull()
    expect(first.latestSuccess?.finishedAt).toBe('2026-09-25T02:00:00Z')

    const second = readBackupStatus(dir, { cursor: first.nextCursor as string }, NOW)
    expect(second.history).toHaveLength(5)
    expect(second.nextCursor).toBeNull()
    // latest* 跨页不变
    expect(second.latestSuccess?.finishedAt).toBe('2026-09-25T02:00:00Z')
    const firstRunIds = first.history.map((run) => run.runId)
    for (const run of second.history) expect(firstRunIds).not.toContain(run.runId)

    expect(() => readBackupStatus(dir, { cursor: 'bad-cursor' }, NOW)).toThrow()
    expect(() => readBackupStatus(dir, { cursor: '../../etc/passwd' }, NOW)).toThrow()
  })

  it('exposes the not-run threshold and does not expose removed fields', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRun(dir, '2026-10-06T02:00:00Z')
    const status = readBackupStatus(dir, {}, NOW)
    expect('notRunAfterMs' in status).toBe(false)
    expect('everSucceeded' in status.alert).toBe(false)
    expect(status.latestBackup).not.toBeNull()
    expect(status.latestBackup?.errorMessage).toBe('')
    expect(status.latestBackup?.phase).toBe('')
    expect(BACKUP_NOT_RUN_AFTER_MS).toBe(26 * 60 * 60 * 1000)
  })
})
