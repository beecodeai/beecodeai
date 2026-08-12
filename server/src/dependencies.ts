import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { ServerDatabase } from './db/database.js'
export interface ServerDependencyOptions {
  publicUrl?: string
  attachmentDir?: string
}
export interface ServerDependencies {
  readonly db: ServerDatabase
  readonly publicUrl: string
  readonly attachmentDir: string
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
  return { db, publicUrl, attachmentDir }
}
