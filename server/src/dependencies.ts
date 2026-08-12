import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DaemonClient, DaemonClientError } from './daemon-client.js'
import type { ServerDatabase } from './db/database.js'
import { GlobalEventPublisher } from './global-events.js'
import { RpcError } from './rpc.js'
import { SessionCoordinator } from './session-coordinator.js'
import { StatusProjector } from './status-projector.js'
import { TaskEventPublisher } from './task-event-publisher.js'
export interface ServerDependencyOptions {
  publicUrl?: string
  attachmentDir?: string
  daemonTimeoutMs?: number
  retryBaseMs?: number
  retryMaxMs?: number
}
export interface ServerDependencies {
  readonly db: ServerDatabase
  readonly publicUrl: string
  readonly attachmentDir: string
  readonly daemonClient: DaemonClient
  readonly coordinator: SessionCoordinator
  readonly statusProjector: StatusProjector
  readonly globalEvents: GlobalEventPublisher
  readonly taskEvents: TaskEventPublisher
  readonly daemonStreamTimeoutMs: number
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
  const attachmentDir = options.attachmentDir ?? join(dirname(db.sqlite.name), 'attachments')
  mkdirSync(attachmentDir, { recursive: true })
  const daemonClient = new DaemonClient(
    options.daemonTimeoutMs === undefined ? {} : { timeoutMs: options.daemonTimeoutMs },
  )
  const globalEvents = new GlobalEventPublisher()
  const taskEvents = new TaskEventPublisher()
  const statusProjector = new StatusProjector(
    db.sqlite,
    async (sessionId) => {
      const row = db.sqlite
        .prepare(
          `SELECT c.daemon_endpoint FROM sessions s JOIN computers c ON c.id=s.computer_id WHERE s.id=?`,
        )
        .get(sessionId) as { daemon_endpoint: string | null } | undefined
      if (!row?.daemon_endpoint) throw new RpcError('ComputerOffline', 'Computer is offline')
      try {
        const result = await daemonClient.status(
          row.daemon_endpoint,
          [sessionId],
          crypto.randomUUID(),
        )
        if (result.sessions.length !== 1 || result.sessions[0]?.session_id !== sessionId)
          throw new RpcError('InvalidDaemonResponse', 'Daemon returned wrong Session status')
        return result.sessions[0].last_status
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
    db.sqlite,
    daemonClient,
    options.retryBaseMs,
    options.retryMaxMs,
    Math.random,
    statusProjector,
  )
  return {
    db,
    publicUrl,
    attachmentDir,
    daemonClient,
    coordinator,
    statusProjector,
    globalEvents,
    taskEvents,
    daemonStreamTimeoutMs: options.daemonTimeoutMs ?? 5000,
  }
}
