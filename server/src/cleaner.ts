import { readdirSync, rmSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import { stringArray } from './business-shared.js'
import type { CommittedChangePublisher } from './committed-changes.js'
import type { DaemonClient } from './daemon-client.js'
import { appendEvent } from './task-events.js'

export interface CleanerOptions {
  attachmentDir: string
  ttlMs: number
  now?: () => number
  intervalMs?: number
  committedChanges?: CommittedChangePublisher
}
const cleanupResponse = z.object({ status: z.enum(['cleaned', 'already-cleaned']) }).strict()
export class Cleaner {
  private running = false
  private timer?: ReturnType<typeof setInterval>
  private stopped = false
  private inFlight: AbortController | undefined
  constructor(
    private readonly db: Database.Database,
    private readonly client: DaemonClient,
    private readonly options: CleanerOptions,
  ) {}
  start() {
    if (this.timer || this.stopped || this.options.ttlMs === 0) return
    void this.tick()
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 60_000)
  }
  async stop() {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    delete this.timer
    this.inFlight?.abort()
    while (this.running) await new Promise((r) => setTimeout(r, 1))
  }
  async tick() {
    if (this.running || this.stopped || this.options.ttlMs === 0) return
    this.running = true
    this.inFlight = new AbortController()
    const before = this.options.committedChanges?.capture()
    try {
      await this.scanOrphans()
      const cutoff = this.now() - this.options.ttlMs
      const tasks = this.db
        .prepare(
          "SELECT id,closed_at FROM tasks WHERE status='closed' AND closed_at IS NOT NULL AND closed_at<=? ORDER BY closed_at,id",
        )
        .all(cutoff) as Array<{ id: string; closed_at: number }>
      for (const task of tasks)
        await this.cleanTask(task.id, task.closed_at, cutoff, this.inFlight.signal)
    } finally {
      if (before) this.options.committedChanges?.publish(before)
      this.inFlight = undefined
      this.running = false
    }
  }
  async scanOrphans() {
    const known = new Set(
      (
        this.db.prepare('SELECT content_ref FROM attachments').all() as Array<{
          content_ref: string
        }>
      ).map((r) => r.content_ref),
    )
    for (const file of files(this.options.attachmentDir)) {
      const ref = relative(this.options.attachmentDir, file).split(sep).join('/')
      if (ref.endsWith('.tmp') || !known.has(ref)) rmSync(file, { force: true })
    }
  }
  private async cleanTask(taskId: string, closedAt: number, cutoff: number, signal: AbortSignal) {
    const sessions = this.db
      .prepare(
        `SELECT s.id,c.daemon_endpoint FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.task_id=? ORDER BY s.id`,
      )
      .all(taskId) as Array<{ id: string; daemon_endpoint: string | null }>
    try {
      for (const session of sessions) {
        if (!session.daemon_endpoint) throw new Error('ComputerOffline')
        await this.client.transient(
          session.daemon_endpoint,
          'session/cleanup',
          { session_id: session.id },
          cleanupResponse,
          crypto.randomUUID(),
          signal,
        )
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          level: 'error',
          component: 'cleaner',
          task_id: taskId,
          phase: 'remote',
          error: String(error),
        }),
      )
      return
    }
    let refs: string[] = []
    try {
      this.db.transaction(() => {
        const current = this.db
          .prepare('SELECT closed_at,status FROM tasks WHERE id=?')
          .get(taskId) as { closed_at: number | null; status: string } | undefined
        if (
          current?.status !== 'closed' ||
          current.closed_at !== closedAt ||
          current.closed_at > cutoff
        )
          return
        refs = (
          this.db
            .prepare('SELECT content_ref FROM attachments WHERE task_id=?')
            .all(taskId) as Array<{ content_ref: string }>
        ).map((r) => r.content_ref)
        for (const row of this.db
          .prepare('SELECT id,related_ids FROM tasks WHERE id!=?')
          .all(taskId) as Array<{ id: string; related_ids: string }>) {
          const next = stringArray(row.related_ids).filter((id) => id !== taskId)
          if (JSON.stringify(next) !== row.related_ids) {
            const at = this.now()
            this.db
              .prepare('UPDATE tasks SET related_ids=?,updated_at=? WHERE id=?')
              .run(JSON.stringify(next), at, row.id)
            appendEvent(this.db, {
              taskId: row.id,
              type: 'tasks_linked',
              payload: { related_task_id: taskId, linked: false },
              author: { type: 'system', id: null, taskId: null },
              at,
            })
          }
        }
        this.db.prepare('DELETE FROM attachments WHERE task_id=?').run(taskId)
        this.db.prepare('DELETE FROM task_events WHERE task_id=?').run(taskId)
        this.db.prepare('DELETE FROM sessions WHERE task_id=?').run(taskId)
        this.db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
      })()
    } catch (error) {
      console.error(
        JSON.stringify({
          level: 'error',
          component: 'cleaner',
          task_id: taskId,
          phase: 'central',
          error: String(error),
        }),
      )
      return
    }
    for (const ref of refs) {
      if (ref.includes('..') || ref.startsWith('/') || ref.startsWith('\\')) continue
      rmSync(join(this.options.attachmentDir, ref), { force: true })
    }
  }
  private now() {
    return this.options.now?.() ?? Date.now()
  }
}
function files(root: string): string[] {
  const result: string[] = []
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name)
      if (entry.isDirectory()) result.push(...files(path))
      else if (entry.isFile()) result.push(path)
    }
  } catch {}
  return result
}
