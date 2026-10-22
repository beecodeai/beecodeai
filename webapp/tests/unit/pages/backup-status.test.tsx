import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import type { BackupAlert, BackupRun, BackupStatus } from '@/lib/sdk/modules/server'

const backupStatus = vi.fn()
const runtime = { user: null as HumanUser | null }

vi.mock('@/app/app-controller', () => ({ useAppRuntime: () => runtime }))
vi.mock('@/services/agent-client', () => ({
  getClient: () => ({ server: { backupStatus } }),
}))

import { BackupStatusPage } from '@/pages/backup-status'
import { useBackupStatusStore } from '@/services/backup-status-store'

const SUPER: HumanUser = {
  id: 1,
  email: 'owner@example.test',
  displayName: 'Owner',
  status: 'active',
  isSuperAdmin: true,
  createdAt: 1,
  updatedAt: 1,
}
const MEMBER: HumanUser = { ...SUPER, id: 2, email: 'member@example.test', isSuperAdmin: false }

const INACTIVE: BackupAlert = {
  active: false,
  reason: null,
  text: null,
  happenedAt: null,
}

function run(overrides: Partial<BackupRun> = {}): BackupRun {
  return {
    runId: '20261006T020000Z-abc123',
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
    dbDumpBytes: 1000,
    attachmentsBytes: 2000,
    giteaBytes: 4096,
    repoTotalBytes: 3000,
    dataSnapshotId: 'abc123',
    serverBuildId: 'build',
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
    latestBackup: run(),
    latestSuccess: run(),
    latestDrill: null,
    latestSuccessDrill: null,
    alert: INACTIVE,
    history: [run()],
    nextCursor: null,
    ...overrides,
  }
}

beforeEach(() => {
  backupStatus.mockReset()
  useBackupStatusStore.getState().reset()
  runtime.user = SUPER
  useBackupStatusStore.getState().setEnabled(true)
})

afterEach(() => {
  useBackupStatusStore.getState().reset()
})

function renderPage() {
  return render(
    <MemoryRouter>
      <BackupStatusPage />
    </MemoryRouter>,
  )
}

describe('BackupStatusPage', () => {
  it('denies members and never requests the superadmin RPC', () => {
    runtime.user = MEMBER
    useBackupStatusStore.getState().reset()
    renderPage()
    expect(screen.getByText('你没有权限查看备份状态')).toBeInTheDocument()
    expect(backupStatus).not.toHaveBeenCalled()
  })

  it('fetches when enabled flips true after mount (cold-start timing)', async () => {
    useBackupStatusStore.getState().reset()
    backupStatus.mockResolvedValue(status())
    renderPage()
    expect(backupStatus).not.toHaveBeenCalled()
    act(() => {
      useBackupStatusStore.getState().setEnabled(true)
    })
    await waitFor(() => expect(backupStatus).toHaveBeenCalledTimes(1))
    expect(await screen.findByText('备份正常')).toBeInTheDocument()
  })

  it('renders the unavailable state when the status dir is not mounted', async () => {
    backupStatus.mockResolvedValue(
      status({
        available: false,
        configured: false,
        enabledAt: null,
        latestBackup: null,
        latestSuccess: null,
        history: [],
      }),
    )
    renderPage()
    expect(await screen.findByText('备份状态不可用')).toBeInTheDocument()
  })

  it('renders the unconfigured state', async () => {
    backupStatus.mockResolvedValue(
      status({ configured: false, latestBackup: null, latestSuccess: null, history: [] }),
    )
    renderPage()
    expect(await screen.findByText('自动备份未开启')).toBeInTheDocument()
  })

  it('renders the pending state with the 启用时间 row', async () => {
    backupStatus.mockResolvedValue(status({ latestBackup: null, latestSuccess: null, history: [] }))
    renderPage()
    expect(await screen.findByText('已开启')).toBeInTheDocument()
    expect(screen.getByText('启用时间')).toBeInTheDocument()
  })

  it('renders normal without the 启用时间 row', async () => {
    backupStatus.mockResolvedValue(status())
    renderPage()
    expect(await screen.findByText('备份正常')).toBeInTheDocument()
    expect(screen.queryByText('启用时间')).not.toBeInTheDocument()
    expect(screen.getByText('abc123')).toBeInTheDocument()
  })

  it('shows the Gitea size next to DB and attachments', async () => {
    backupStatus.mockResolvedValue(status())
    renderPage()
    expect(await screen.findByText('数据量')).toBeInTheDocument()
    expect(screen.getByText(/Gitea 4 KB/)).toBeInTheDocument()
  })

  it('renders failure with the engine errorMessage and error code', async () => {
    const failed = run({
      result: 'failure',
      resultText: '失败',
      errorCode: 'dump_failed',
      errorMessage: '数据库导出失败：连接超时',
    })
    backupStatus.mockResolvedValue(
      status({
        latestBackup: failed,
        latestSuccess: null,
        history: [failed],
        alert: {
          active: true,
          reason: 'failure',
          text: '备份失败：数据库导出失败：连接超时',
          happenedAt: failed.finishedAt,
        },
      }),
    )
    renderPage()
    expect(await screen.findByText('备份失败')).toBeInTheDocument()
    expect(screen.getAllByText('数据库导出失败：连接超时').length).toBeGreaterThan(0)
    expect(screen.getByText('dump_failed')).toBeInTheDocument()
    expect(screen.queryByText('启用时间')).not.toBeInTheDocument()
  })

  it('renders the running state with current phase', async () => {
    const running = run({
      result: '',
      resultText: '进行中',
      finishedAt: '',
      durationMs: 192000,
      phase: 'db_dump',
    })
    backupStatus.mockResolvedValue(
      status({ running, latestBackup: null, latestSuccess: null, history: [] }),
    )
    renderPage()
    expect(await screen.findByText('备份进行中')).toBeInTheDocument()
    expect(screen.getByText(/当前：导出数据库/)).toBeInTheDocument()
  })

  it('renders the interrupted state per kind', async () => {
    const interrupted = run({
      kind: 'drill',
      result: '',
      resultText: '未完成',
      finishedAt: '',
      durationMs: 90000,
      phase: 'restore',
    })
    backupStatus.mockResolvedValue(
      status({ interrupted, latestBackup: null, latestSuccess: null, history: [] }),
    )
    renderPage()
    expect(await screen.findByText('上次演练未完成')).toBeInTheDocument()
  })

  it('renders the drill-stale card and the last successful drill row', async () => {
    const skippedDrill = run({
      kind: 'drill',
      result: 'skipped',
      resultText: '已跳过',
      finishedAt: '2026-10-04T04:00:00Z',
    })
    const lastSuccessDrill = run({
      kind: 'drill',
      finishedAt: '2026-09-28T04:12:00Z',
    })
    backupStatus.mockResolvedValue(
      status({
        latestDrill: skippedDrill,
        latestSuccessDrill: lastSuccessDrill,
        history: [skippedDrill],
        alert: {
          active: true,
          reason: 'drill_stale',
          text: '超过 8 天没有成功恢复演练',
          happenedAt: lastSuccessDrill.finishedAt,
        },
      }),
    )
    renderPage()
    expect(await screen.findByText('恢复演练陈旧')).toBeInTheDocument()
    expect(screen.getByText('上次成功')).toBeInTheDocument()
    expect(screen.getByText(/超过 8 天没有成功恢复演练/)).toBeInTheDocument()
  })

  it('renders not_run and loads more history with the cursor', async () => {
    const old = run({ finishedAt: '2026-10-03T02:00:00Z' })
    const notRunAlert: BackupAlert = {
      active: true,
      reason: 'not_run',
      text: '超过 24 小时没有成功备份',
      happenedAt: old.finishedAt,
    }
    backupStatus
      .mockResolvedValueOnce(
        status({
          latestBackup: old,
          latestSuccess: old,
          history: [old],
          nextCursor: '2026-10/20261003T020000Z-abc123.jsonl',
          alert: notRunAlert,
        }),
      )
      .mockResolvedValueOnce(
        status({
          latestBackup: old,
          latestSuccess: old,
          history: [run({ runId: 'r2', finishedAt: '2026-10-02T02:00:00Z' })],
          nextCursor: null,
          alert: notRunAlert,
        }),
      )
    renderPage()
    expect(await screen.findByText('备份未执行')).toBeInTheDocument()
    expect(screen.queryByText('启用时间')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '加载更多' }))
    await waitFor(() => expect(backupStatus).toHaveBeenCalledTimes(2))
    expect(backupStatus).toHaveBeenLastCalledWith('2026-10/20261003T020000Z-abc123.jsonl')
  })
})
