import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BACKUP_NOT_RUN_AFTER_MS,
  humanizeErrorCode,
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
function writeRecord(
  dir: string,
  iso: string,
  record: Record<string, unknown>,
  pid = 123,
  doubleTimestamp = true,
): string {
  const month = iso.slice(0, 7)
  const out = join(dir, month)
  mkdirSync(out, { recursive: true })
  const ts = compact(iso)
  const name = doubleTimestamp ? `${ts}-${ts}-${pid}.json` : `${ts}-${pid}.json`
  writeFileSync(join(out, name), JSON.stringify(record))
  return `${month}/${name}`
}
function writeEnabled(dir: string, since: string): void {
  writeFileSync(
    join(dir, 'enabled.json'),
    JSON.stringify({ schema: 1, enabled: true, deployment: 'prod', since }),
  )
}
function backup(iso: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: 1,
    kind: 'backup',
    runId: `r-${iso}`,
    startedAt: iso,
    finishedAt: iso,
    durationMs: 600000,
    result: 'success',
    errorCode: '',
    deployment: 'prod',
    dbDumpBytes: 1,
    attachmentsBytes: 2,
    repoTotalBytes: 3,
    snapshotId: 'abc',
    serverBuildId: 'build',
    ...overrides,
  }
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
  })

  it('treats missing enabled.json as unconfigured even when records exist', () => {
    const dir = makeDir()
    writeRecord(dir, '2026-10-06T02:00:00Z', backup('2026-10-06T02:00:00Z'))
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

  it('treats an unparseable since as not_run rather than normal', () => {
    const dir = makeDir()
    writeFileSync(
      join(dir, 'enabled.json'),
      JSON.stringify({ schema: 1, enabled: true, since: 'not-a-date' }),
    )
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.enabledSince).toBeNull()
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'not_run',
      text: '自动备份已开启，但还没有成功备份记录',
    })
  })

  it('is normal for a recent successful backup', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-30T00:00:00Z')
    writeRecord(dir, '2026-10-06T02:00:00Z', backup('2026-10-06T02:00:00Z'))
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestBackup?.result).toBe('success')
    expect(status.latestSuccess?.result).toBe('success')
    expect(status.alert).toMatchObject({ active: false, reason: null, everSucceeded: true })
  })

  it('prioritises failure over not_run', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRecord(
      dir,
      '2026-10-04T02:00:00Z',
      backup('2026-10-04T02:00:00Z', { result: 'failure', errorCode: 'dump_failed' }),
    )
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'failure',
      text: '备份失败：数据库导出失败',
    })
  })

  it('alerts not_run when the last success is older than the threshold', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRecord(dir, '2026-10-05T05:00:00Z', backup('2026-10-05T05:00:00Z'))
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'not_run',
      text: '超过 24 小时没有成功备份',
    })
  })

  it('does not let skipped or dry_run mask not_run', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRecord(
      dir,
      '2026-10-06T02:00:00Z',
      backup('2026-10-06T02:00:00Z', { result: 'skipped', errorCode: 'locked' }),
    )
    writeRecord(
      dir,
      '2026-10-06T03:00:00Z',
      backup('2026-10-06T03:00:00Z', { result: 'success', errorCode: 'dry_run' }),
    )
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestBackup).toBeNull()
    expect(status.latestSuccess).toBeNull()
    expect(status.alert).toMatchObject({
      active: true,
      reason: 'not_run',
      text: '已开启超过 24 小时，仍没有成功备份',
    })
    expect(status.history.find((run) => run.errorCode === 'dry_run')?.resultText).toBe('预检')
    expect(status.history.find((run) => run.errorCode === 'locked')?.resultText).toBe('已跳过')
  })

  it('recognises both single and double timestamp file names', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRecord(dir, '2026-10-05T02:00:00Z', backup('2026-10-05T02:00:00Z'), 1, false)
    writeRecord(dir, '2026-10-06T02:00:00Z', backup('2026-10-06T02:00:00Z'), 2, true)
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.history).toHaveLength(2)
    expect(status.latestSuccess?.finishedAt).toBe('2026-10-06T02:00:00Z')
  })

  it('skips malformed records without throwing', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    const month = join(dir, '2026-10')
    mkdirSync(month, { recursive: true })
    writeFileSync(join(month, '20261006T010000Z-1.json'), '{not json')
    writeFileSync(join(month, '20261006T020000Z-2.json'), JSON.stringify({ foo: 'bar' }))
    writeRecord(dir, '2026-10-06T03:00:00Z', backup('2026-10-06T03:00:00Z'))
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.history).toHaveLength(1)
    expect(status.latestSuccess?.finishedAt).toBe('2026-10-06T03:00:00Z')
  })

  it('ignores unknown fields and unknown values without throwing', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRecord(dir, '2026-10-06T02:00:00Z', {
      ...backup('2026-10-06T02:00:00Z'),
      futureField: { nested: true },
    })
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestSuccess?.finishedAt).toBe('2026-10-06T02:00:00Z')
  })

  it('paginates history with a stable cursor and rejects invalid cursors', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    for (let day = 1; day <= 25; day += 1) {
      const dd = String(day).padStart(2, '0')
      const iso = `2026-09-${dd}T02:00:00Z`
      writeRecord(dir, iso, backup(iso))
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
    const firstJsons = first.history.map((run) => run.finishedAt)
    for (const run of second.history) expect(firstJsons).not.toContain(run.finishedAt)

    expect(() => readBackupStatus(dir, { cursor: 'bad-cursor' }, NOW)).toThrow()
    expect(() => readBackupStatus(dir, { cursor: '../../etc/passwd' }, NOW)).toThrow()
  })

  it('reads drill rtoMs and humanises unknown error codes', () => {
    const dir = makeDir()
    writeEnabled(dir, '2026-09-01T00:00:00Z')
    writeRecord(dir, '2026-10-05T02:00:00Z', backup('2026-10-05T02:00:00Z'))
    writeRecord(dir, '2026-10-05T04:00:00Z', {
      ...backup('2026-10-05T04:00:00Z'),
      kind: 'drill',
      rtoMs: 360000,
    })
    writeRecord(
      dir,
      '2026-10-04T02:00:00Z',
      backup('2026-10-04T02:00:00Z', { errorCode: 'something_new', result: 'failure' }),
    )
    const status = readBackupStatus(dir, {}, NOW)
    expect(status.latestDrill?.rtoMs).toBe(360000)
    expect(status.history.find((run) => run.errorCode === 'something_new')?.errorText).toBe(
      '未知错误，请查看服务器宿主日志',
    )
  })

  it('exposes the not-run threshold and empty humanised error', () => {
    expect(readBackupStatus(makeDir(), {}, NOW).notRunAfterMs).toBe(BACKUP_NOT_RUN_AFTER_MS)
    expect(BACKUP_NOT_RUN_AFTER_MS).toBe(26 * 60 * 60 * 1000)
    expect(humanizeErrorCode('')).toBe('')
    expect(humanizeErrorCode('locked')).toBe('已有备份任务在运行，本次跳过')
  })
})
