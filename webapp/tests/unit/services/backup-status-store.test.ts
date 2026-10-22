import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { BackupRun, BackupStatus } from '@/lib/sdk/modules/server'

const backupStatus = vi.fn()
let client: unknown = null
vi.mock('@/services/agent-client', () => ({ getClient: () => client }))

import { useBackupStatusStore } from '@/services/backup-status-store'

function run(overrides: Partial<BackupRun> = {}): BackupRun {
  return {
    runId: 'r1',
    kind: 'backup',
    startedAt: '2026-10-06T02:00:00Z',
    finishedAt: '2026-10-06T02:12:00Z',
    durationMs: 720000,
    phase: '',
    result: 'success',
    resultText: '成功',
    errorCode: '',
    errorMessage: '',
    deployment: 'prod',
    dbDumpBytes: 0,
    attachmentsBytes: 0,
    giteaBytes: 0,
    repoTotalBytes: 0,
    dataSnapshotId: '',
    serverBuildId: '',
    ...overrides,
  }
}

function status(overrides: Partial<BackupStatus> = {}): BackupStatus {
  return {
    available: true,
    configured: true,
    enabledAt: '2026-10-01T00:00:00Z',
    running: null,
    interrupted: null,
    latestBackup: null,
    latestSuccess: null,
    latestDrill: null,
    latestSuccessDrill: null,
    alert: { active: false, reason: null, text: null, happenedAt: null },
    history: [],
    nextCursor: null,
    ...overrides,
  }
}

beforeEach(() => {
  backupStatus.mockReset()
  client = { server: { backupStatus } }
  useBackupStatusStore.getState().reset()
})

describe('backup status store', () => {
  it('does not request while disabled (non-superadmin gate)', async () => {
    await useBackupStatusStore.getState().refresh()
    await useBackupStatusStore.getState().loadMore()
    expect(backupStatus).not.toHaveBeenCalled()
  })

  it('does not request without an SDK client', async () => {
    client = null
    useBackupStatusStore.getState().setEnabled(true)
    await useBackupStatusStore.getState().refresh()
    expect(backupStatus).not.toHaveBeenCalled()
  })

  it('fetches once enabled and stores the status', async () => {
    backupStatus.mockResolvedValue(status())
    useBackupStatusStore.getState().setEnabled(true)
    await useBackupStatusStore.getState().refresh()
    expect(backupStatus).toHaveBeenCalledTimes(1)
    expect(useBackupStatusStore.getState().status?.available).toBe(true)
    expect(useBackupStatusStore.getState().loading).toBe(false)
  })

  it('merges history on load more and passes the cursor', async () => {
    backupStatus
      .mockResolvedValueOnce(
        status({ history: [run()], nextCursor: '2026-10/20261003T020000Z-abc123.jsonl' }),
      )
      .mockResolvedValueOnce(status({ history: [run({ runId: 'r2' })], nextCursor: null }))
    useBackupStatusStore.getState().setEnabled(true)
    await useBackupStatusStore.getState().refresh()
    await useBackupStatusStore.getState().loadMore()
    expect(backupStatus).toHaveBeenLastCalledWith('2026-10/20261003T020000Z-abc123.jsonl')
    expect(useBackupStatusStore.getState().status?.history).toHaveLength(2)
    expect(useBackupStatusStore.getState().status?.nextCursor).toBeNull()
  })

  it('clears everything on reset', async () => {
    backupStatus.mockResolvedValue(status())
    useBackupStatusStore.getState().setEnabled(true)
    await useBackupStatusStore.getState().refresh()
    useBackupStatusStore.getState().reset()
    expect(useBackupStatusStore.getState().status).toBeNull()
    expect(useBackupStatusStore.getState().enabled).toBe(false)
  })
})
