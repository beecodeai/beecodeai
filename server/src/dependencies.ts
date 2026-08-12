import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DaemonClient } from './daemon-client.js'
import type { ServerDatabase } from './db/database.js'
import { SessionCoordinator } from './session-coordinator.js'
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
  const coordinator = new SessionCoordinator(
    db.sqlite,
    daemonClient,
    options.retryBaseMs,
    options.retryMaxMs,
  )
  return { db, publicUrl, attachmentDir, daemonClient, coordinator }
}
