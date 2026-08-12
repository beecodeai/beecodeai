import type { ServerDatabase } from './db/database.js'
export interface ServerDependencies {
  readonly db: ServerDatabase
}
export function createServerDependencies(db: ServerDatabase): ServerDependencies {
  return { db }
}
