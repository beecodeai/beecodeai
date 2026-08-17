import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { eq } from 'drizzle-orm'
import { Cleaner } from './cleaner.js'
import { CommittedChangePublisher } from './committed-changes.js'
import { DaemonClient, DaemonClientError } from './daemon-client.js'
import type { ServerDatabase } from './db/database.js'
import { computers, sessions } from './db/schema.js'
import { GlobalEventPublisher } from './global-events.js'
import { RpcError } from './rpc.js'
import { Scheduler } from './scheduler.js'
import { SessionCoordinator } from './session-coordinator.js'
import { StatusProjector } from './status-projector.js'
import { TaskEventPublisher } from './task-event-publisher.js'
export interface ServerDependencyOptions {
  publicUrl?: string
  internalUrl?: string
  attachmentDir?: string
  daemonTimeoutMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
  schedulerIntervalMs?: number
  autoFollowUpMs?: number
  cleanerIntervalMs?: number
  taskTtlMs?: number
}
export interface ServerDependencies {
  readonly db: ServerDatabase
  readonly publicUrl: string
  readonly internalUrl: string
  readonly attachmentDir: string
  readonly daemonClient: DaemonClient
  readonly coordinator: SessionCoordinator
  readonly statusProjector: StatusProjector
  readonly globalEvents: GlobalEventPublisher
  readonly taskEvents: TaskEventPublisher
  readonly scheduler: Scheduler
  readonly committedChanges: CommittedChangePublisher
  readonly cleaner: Cleaner
}
export function createServerDependencies(
  db: ServerDatabase,
  options: ServerDependencyOptions = {},
): ServerDependencies {
  const publicUrl = (options.publicUrl ?? process.env.BEECODEAI_SERVER_PUBLIC_URL ?? '').replace(
    /\/+$/,
    '',
  )
  if (!publicUrl || !/^https?:\/\//.test(publicUrl))
    throw new Error('BEECODEAI_SERVER_PUBLIC_URL must be an HTTP(S) URL')
  const internalUrl = (
    options.internalUrl ??
    process.env.BEECODEAI_SERVER_INTERNAL_URL ??
    publicUrl
  ).replace(/\/+$/, '')
  if (!internalUrl || !/^https?:\/\//.test(internalUrl))
    throw new Error('BEECODEAI_SERVER_INTERNAL_URL must be an HTTP(S) URL')
  const attachmentDir = options.attachmentDir ?? join(process.cwd(), 'data', 'attachments')
  mkdirSync(attachmentDir, { recursive: true })
  const daemonClient = new DaemonClient(
    options.daemonTimeoutMs === undefined ? {} : { timeoutMs: options.daemonTimeoutMs },
  )
  const globalEvents = new GlobalEventPublisher()
  const taskEvents = new TaskEventPublisher()
  const committedChanges = new CommittedChangePublisher(globalEvents, taskEvents)
  const statusProjector = new StatusProjector(
    db.orm,
    async (sessionId) => {
      const [row] = await db.orm
        .select({ daemonEndpoint: computers.daemonEndpoint })
        .from(sessions)
        .innerJoin(computers, eq(computers.id, sessions.computerId))
        .where(eq(sessions.id, sessionId))
        .limit(1)
      if (!row?.daemonEndpoint) throw new RpcError('ComputerOffline', 'Computer is offline')
      try {
        const result = await daemonClient.status(
          row.daemonEndpoint,
          [sessionId],
          crypto.randomUUID(),
        )
        if (result.sessions.length !== 1 || result.sessions[0]?.sessionId !== sessionId)
          throw new RpcError('InvalidDaemonResponse', 'Daemon returned wrong Session status')
        return result.sessions[0].lastStatus
      } catch (error) {
        if (error instanceof RpcError) throw error
        if (error instanceof DaemonClientError) {
          if (error.code === 'InvalidDaemonResponse')
            throw new RpcError('InvalidDaemonResponse', error.message)
          if (error.code === 'ComputerOffline') throw new RpcError('ComputerOffline', error.message)
        }
        throw new RpcError('OutcomeUnknown', 'Daemon status outcome is unknown')
      }
    },
    (event) => globalEvents.publish(event),
  )
  const coordinator = new SessionCoordinator(
    db.orm,
    daemonClient,
    options.retryBaseMs,
    options.retryMaxMs,
    Math.random,
    statusProjector,
  )
  const scheduler = new Scheduler(db.orm, {
    wakeTask: (taskId) => coordinator.wakeTask(taskId),
    enqueueTask: (taskId) => coordinator.enqueueTask(taskId),
    autoFollowUpMs: options.autoFollowUpMs ?? 15 * 60_000,
    committedChanges,
    ...(options.schedulerIntervalMs === undefined
      ? {}
      : { intervalMs: options.schedulerIntervalMs }),
  })
  const cleaner = new Cleaner(db.orm, daemonClient, {
    ttlMs: options.taskTtlMs ?? 0,
    ...(options.cleanerIntervalMs === undefined ? {} : { intervalMs: options.cleanerIntervalMs }),
  })
  return {
    db,
    publicUrl,
    internalUrl,
    attachmentDir,
    daemonClient,
    coordinator,
    statusProjector,
    globalEvents,
    taskEvents,
    scheduler,
    committedChanges,
    cleaner,
  }
}
