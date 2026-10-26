import { z } from 'zod'
import { BuildIdSchema } from '../../schemas/build-id'
import type { HttpClient } from '../http-transport'

const ServerHealthSchema = z.object({
  service: z.literal('beecodeai-server'),
  ready: z.literal(true),
  initialized: z.boolean(),
  buildId: BuildIdSchema.optional(),
  deployment: z.string().nullable().optional(),
  // 旧 Server 不带该字段：默认按已启用，保持旧行为（Server 先升级、App 后升级）。
  giteaEnabled: z.boolean().default(true),
  search: z
    .object({
      state: z.enum(['normal', 'degraded', 'rebuilding', 'unavailable']),
      pendingDocuments: z.number().int().nonnegative(),
      oldestPendingAt: z.number().int().nonnegative().nullable(),
    })
    .optional(),
})
export type ServerHealth = z.infer<typeof ServerHealthSchema>

const BackupRunSchema = z.object({
  runId: z.string(),
  kind: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number(),
  phase: z.string(),
  result: z.string(),
  resultText: z.string(),
  errorCode: z.string(),
  errorMessage: z.string(),
  deployment: z.string(),
  dbDumpBytes: z.number(),
  attachmentsBytes: z.number(),
  // Server 先升级：旧 Server 不带该字段时按 0 处理，避免备份状态页解析失败。
  giteaBytes: z.number().default(0),
  repoTotalBytes: z.number(),
  dataSnapshotId: z.string(),
  serverBuildId: z.string(),
  recoveryDurationMs: z.number().optional(),
})
export type BackupRun = z.infer<typeof BackupRunSchema>

const BackupAlertSchema = z.object({
  active: z.boolean(),
  reason: z.enum(['failure', 'not_run', 'interrupted', 'drill_stale']).nullable(),
  text: z.string().nullable(),
  happenedAt: z.string().nullable(),
})
export type BackupAlert = z.infer<typeof BackupAlertSchema>

const BackupStatusSchema = z.object({
  available: z.boolean(),
  configured: z.boolean(),
  enabledAt: z.string().nullable(),
  running: BackupRunSchema.nullable(),
  interrupted: BackupRunSchema.nullable(),
  latestBackup: BackupRunSchema.nullable(),
  latestSuccess: BackupRunSchema.nullable(),
  latestDrill: BackupRunSchema.nullable(),
  latestSuccessDrill: BackupRunSchema.nullable(),
  alert: BackupAlertSchema,
  history: z.array(BackupRunSchema),
  nextCursor: z.string().nullable(),
})
export type BackupStatus = z.infer<typeof BackupStatusSchema>

export class ServerModule {
  private readonly http: HttpClient
  constructor(http: HttpClient) {
    this.http = http
  }
  async health(): Promise<ServerHealth> {
    return ServerHealthSchema.parse(
      await this.http.post('server/health', {}, undefined, { token: null }),
    )
  }
  async backupStatus(cursor?: string): Promise<BackupStatus> {
    const params: Record<string, unknown> = {}
    if (cursor !== undefined) params.cursor = cursor
    return BackupStatusSchema.parse(await this.http.post('server/backup/status', params))
  }
}
