import { z } from 'zod'
import { BuildIdSchema } from '../../schemas/build-id'
import type { HttpClient } from '../http-transport'

const ServerHealthSchema = z.object({
  service: z.literal('beecodeai-server'),
  ready: z.literal(true),
  initialized: z.boolean(),
  buildId: BuildIdSchema.optional(),
  deployment: z.string().nullable().optional(),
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
  result: z.string(),
  resultText: z.string(),
  tone: z.enum(['success', 'failure', 'skipped', 'neutral']),
  errorCode: z.string(),
  errorText: z.string(),
  deployment: z.string(),
  dbDumpBytes: z.number(),
  attachmentsBytes: z.number(),
  repoTotalBytes: z.number(),
  snapshotId: z.string(),
  serverBuildId: z.string(),
  rtoMs: z.number().optional(),
})
export type BackupRun = z.infer<typeof BackupRunSchema>

const BackupAlertSchema = z.object({
  active: z.boolean(),
  reason: z.enum(['failure', 'not_run']).nullable(),
  text: z.string().nullable(),
  happenedAt: z.string().nullable(),
  everSucceeded: z.boolean(),
})
export type BackupAlert = z.infer<typeof BackupAlertSchema>

const BackupStatusSchema = z.object({
  available: z.boolean(),
  configured: z.boolean(),
  enabledSince: z.string().nullable(),
  notRunAfterMs: z.number(),
  latestBackup: BackupRunSchema.nullable(),
  latestSuccess: BackupRunSchema.nullable(),
  latestDrill: BackupRunSchema.nullable(),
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
