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
          "SELECT id,closedAt FROM tasks WHERE status='closed' AND closedAt IS NOT NULL AND closedAt<=? ORDER BY closedAt,id",
        )
        .all(cutoff) as Array<{ id: string; closedAt: number }>
      for (const task of tasks)
        await this.cleanTask(task.id, task.closedAt, cutoff, this.inFlight.signal)
    } finally {
      if (before) this.options.committedChanges?.publish(before)
      this.inFlight = undefined
      this.running = false
    }
  }
  async scanOrphans() {
    const known = new Set(
      (
        this.db.prepare('SELECT contentRef FROM attachments').all() as Array<{
          contentRef: string
        }>
      ).map((r) => r.contentRef),
    )
    for (const file of files(this.options.attachmentDir)) {
      const ref = relative(this.options.attachmentDir, file).split(sep).join('/')
      if (ref.endsWith('.tmp') || !known.has(ref)) rmSync(file, { force: true })
    }
  }
  private async cleanTask(taskId: string, closedAt: number, cutoff: number, signal: AbortSignal) {
    const sessions = this.db
      .prepare(
        `SELECT s.id,c.daemonEndpoint FROM sessions s JOIN computers c ON c.id=s.computerId WHERE s.taskId=? ORDER BY s.id`,
      )
      .all(taskId) as Array<{ id: string; daemonEndpoint: string | null }>
    try {
      for (const session of sessions) {
        if (!session.daemonEndpoint) throw new Error('ComputerOffline')
        await this.client.transient(
          session.daemonEndpoint,
          'session/cleanup',
          { sessionId: session.id },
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
          taskId: taskId,
          phase: 'remote',
          code:
            error && typeof error === 'object' && 'code' in error
              ? String(error.code)
              : 'UnknownError',
          message: error instanceof Error ? error.message : String(error),
          error: String(error),
        }),
      )
      return
    }
    let refs: string[] = []
    try {
      this.db.transaction(() => {
        const current = this.db
          .prepare('SELECT closedAt,status FROM tasks WHERE id=?')
          .get(taskId) as { closedAt: number | null; status: string } | undefined
        if (
          current?.status !== 'closed' ||
          current.closedAt !== closedAt ||
          current.closedAt > cutoff
        )
          return
        refs = (
          this.db
            .prepare('SELECT contentRef FROM attachments WHERE taskId=?')
            .all(taskId) as Array<{ contentRef: string }>
        ).map((r) => r.contentRef)
        for (const row of this.db
          .prepare('SELECT id,relatedIds FROM tasks WHERE id!=?')
          .all(taskId) as Array<{ id: string; relatedIds: string }>) {
          const next = stringArray(row.relatedIds).filter((id) => id !== taskId)
          if (JSON.stringify(next) !== row.relatedIds) {
            const at = this.now()
            this.db
              .prepare('UPDATE tasks SET relatedIds=?,updatedAt=? WHERE id=?')
              .run(JSON.stringify(next), at, row.id)
            appendEvent(this.db, {
              taskId: row.id,
              type: 'tasks_linked',
              payload: { relatedTaskId: taskId, linked: false },
              author: { type: 'system', id: null, taskId: null },
              at,
            })
          }
        }
        this.db.prepare('DELETE FROM attachments WHERE taskId=?').run(taskId)
        this.db.prepare('DELETE FROM taskEvents WHERE taskId=?').run(taskId)
        this.db.prepare('DELETE FROM sessions WHERE taskId=?').run(taskId)
        this.db.prepare('DELETE FROM tasks WHERE id=?').run(taskId)
      })()
    } catch (error) {
      console.error(
        JSON.stringify({
          level: 'error',
          component: 'cleaner',
          taskId: taskId,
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
