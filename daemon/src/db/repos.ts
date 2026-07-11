/**
 * Repos 数据库操作 — CRUD
 *
 * slug 即主键 id，创建后不可变。
 * 硬删除。
 * 支持两种类型：'git'（Git 仓库克隆）和 'local_path'（固定本地路径）。
 */
import { desc, eq } from 'drizzle-orm'
import type { DrizzleDb } from './database'
import { repos } from './schema'

export interface RepoRow {
  id: string
  repo_type: string
  git_url: string | null
  branch: string
  description: string | null
  /** 工作子目录（相对路径），用于 Monorepo 支持；null 表示使用仓库根目录 */
  subdirectory: string | null
  /** 固定本地路径（仅 repo_type='local_path' 时使用） */
  local_path: string | null
  /** 是否允许执行 .beecodeai/init.sh 初始化脚本（安全 opt-in，默认关闭） */
  allow_init_script: boolean
  /** 关联的数据源 ID 列表（JSON 数组），无需在任务中手动 @ 即可默认可用。不做级联删除。 */
  data_source_ids: string[]
  created_at: number
  updated_at: number
}

/** drizzle 查询结果行类型 */
type RepoDbRow = {
  id: string
  repoType: string
  gitUrl: string | null
  branch: string | null
  description: string | null
  subdirectory: string | null
  localPath: string | null
  allowInitScript: number
  dataSourceIds: string
  createdAt: number
  updatedAt: number
}

/** 将 data_source_ids 原始 JSON 串解析为字符串数组，失败/非法时回退空数组 */
function parseDataSourceIds(raw: string | null | undefined): string[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) {
      return parsed.filter((v): v is string => typeof v === 'string')
    }
    return []
  } catch {
    return []
  }
}

/** 将 drizzle 查询结果映射为 RepoRow（snake_case） */
function toRepoRow(row: RepoDbRow): RepoRow {
  return {
    id: row.id,
    repo_type: row.repoType,
    git_url: row.gitUrl,
    branch: row.branch ?? 'main',
    description: row.description,
    subdirectory: row.subdirectory ?? null,
    local_path: row.localPath ?? null,
    allow_init_script: row.allowInitScript === 1,
    data_source_ids: parseDataSourceIds(row.dataSourceIds),
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  }
}

interface CreateRepoData {
  id: string
  repo_type?: string
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  local_path?: string | null
  allow_init_script?: boolean
  /** 关联的数据源 ID 列表 */
  data_source_ids?: string[]
}

interface UpdateRepoData {
  repo_type?: string
  git_url?: string
  branch?: string
  description?: string
  subdirectory?: string | null
  local_path?: string | null
  allow_init_script?: boolean
  /** 关联的数据源 ID 列表 */
  data_source_ids?: string[]
}

export function listRepos(db: DrizzleDb): RepoRow[] {
  const rows = db.select().from(repos).orderBy(desc(repos.createdAt)).all() as RepoDbRow[]
  return rows.map(toRepoRow)
}

export function getRepo(db: DrizzleDb, id: string): RepoRow | undefined {
  const row = db.select().from(repos).where(eq(repos.id, id)).get() as RepoDbRow | undefined
  return row ? toRepoRow(row) : undefined
}

export function createRepo(db: DrizzleDb, data: CreateRepoData): RepoRow {
  const now = Date.now()
  db.insert(repos)
    .values({
      id: data.id,
      repoType: data.repo_type ?? 'git',
      gitUrl: data.git_url ?? null,
      branch: data.branch ?? 'main',
      description: data.description ?? null,
      subdirectory: data.subdirectory ?? null,
      localPath: data.local_path ?? null,
      allowInitScript: data.allow_init_script ? 1 : 0,
      dataSourceIds: JSON.stringify(data.data_source_ids ?? []),
      createdAt: now,
      updatedAt: now,
    })
    .run()
  return getRepo(db, data.id)!
}

export function updateRepo(db: DrizzleDb, id: string, data: UpdateRepoData): RepoRow | undefined {
  const existing = getRepo(db, id)
  if (!existing) return undefined

  const now = Date.now()
  const sets: Record<string, unknown> = { updatedAt: now }

  if (data.repo_type !== undefined) sets.repoType = data.repo_type
  if (data.git_url !== undefined) sets.gitUrl = data.git_url
  if (data.branch !== undefined) sets.branch = data.branch
  if (data.description !== undefined) sets.description = data.description
  if (data.subdirectory !== undefined) sets.subdirectory = data.subdirectory
  if (data.local_path !== undefined) sets.localPath = data.local_path
  if (data.allow_init_script !== undefined) sets.allowInitScript = data.allow_init_script ? 1 : 0
  if (data.data_source_ids !== undefined) sets.dataSourceIds = JSON.stringify(data.data_source_ids)

  db.update(repos).set(sets).where(eq(repos.id, id)).run()
  return getRepo(db, id)
}

export function deleteRepo(db: DrizzleDb, id: string): boolean {
  const existing = getRepo(db, id)
  if (!existing) return false
  db.delete(repos).where(eq(repos.id, id)).run()
  return true
}
