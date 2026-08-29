import type Database from 'better-sqlite3'
import type { ServerOrm } from '../../src/db/database.js'
import type * as schema from '../../src/db/schema.js'
import type { V5IdMaps } from './import-ids.js'

export type SourceRow = Record<string, unknown>
export type InsertRow<T extends { $inferInsert: unknown }> = T['$inferInsert']

export interface TableCount {
  table: string
  source: number
  imported: number
  dropped: number
}

export interface V5ImportReport {
  computerId: number
  computerName: string
  importedAt: number
  tables: TableCount[]
  taskEvents: Omit<TableCount, 'table'>
  agents: Omit<TableCount, 'table'>
  sessions: Omit<TableCount, 'table'>
  stubRepos: string[]
  deadAuthors: Array<{ slug: string; tombstoneId: number; events: number }>
  renamedNames: Array<{ table: string; key: string; from: string; to: string }>
  droppedCredentialRefs: Array<{ task: string; credential: string }>
  droppedAgentChanges: number
  mentions: { rewritten: number; keptUnmapped: number }
  idRanges: Record<string, { min: number; max: number } | null>
  attachments: {
    filesFound: number
    imported: number
    orphans: number
    missing: number
    missingRefs: string[]
    oversized: number
    oversizedRefs: string[]
    oversizedSizeBytes: Record<string, number>
    sha256: Record<string, string>
  }
}

export interface ImportRows {
  computers: InsertRow<typeof schema.computers>[]
  modelProviders: InsertRow<typeof schema.modelProviders>[]
  credentials: InsertRow<typeof schema.credentials>[]
  credentialFiles: InsertRow<typeof schema.credentialFiles>[]
  repos: InsertRow<typeof schema.repos>[]
  memoryPools: InsertRow<typeof schema.memoryPools>[]
  agents: InsertRow<typeof schema.agents>[]
  memories: InsertRow<typeof schema.memories>[]
  tasks: InsertRow<typeof schema.tasks>[]
  taskEvents: InsertRow<typeof schema.taskEvents>[]
  sessions: InsertRow<typeof schema.sessions>[]
  attachments: InsertRow<typeof schema.attachments>[]
  collections: InsertRow<typeof schema.collections>[]
  pullRequests: InsertRow<typeof schema.pullRequests>[]
}

export interface ImportContext {
  source: Database.Database
  maps: V5IdMaps
  names: {
    providers: Map<string, string>
    credentials: Map<string, string>
    repos: Map<string, string>
    agents: Map<string, string>
  }
  computerId: number
  now: number
  report: V5ImportReport
}

export interface RunV5ImportOptions {
  source: Database.Database
  target: ServerOrm
  computerName: string
  uploadsDirs: string[]
  attachmentDir: string
  now?: number
}

export function emptyRows(): ImportRows {
  return {
    computers: [],
    modelProviders: [],
    credentials: [],
    credentialFiles: [],
    repos: [],
    memoryPools: [],
    agents: [],
    memories: [],
    tasks: [],
    taskEvents: [],
    sessions: [],
    attachments: [],
    collections: [],
    pullRequests: [],
  }
}

export function stringValue(value: unknown): string {
  return String(value)
}

export function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

export function numberValue(value: unknown): number {
  return Number(value)
}

export function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

export function parseJson<T>(value: string): T {
  return JSON.parse(value) as T
}
