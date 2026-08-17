/**
 * v5 快照 → v6 Server 库的可复用导入核心。
 *
 * 设计约定（docs/proposals/beecodeai_518-v5-import-numeric-id.md）：
 * - 幂等：每次执行先清空 v6 业务表（保留 computers / __server_migrations）再全量导入；
 *   数字 ID 由确定性规则分配（见 v5-import-ids.ts），重复导入结果一致；
 * - 源数据出现映射规则未覆盖的值时抛错终止，不静默转换或丢弃；
 * - stage_changed 事件与 external agent 按拍板丢弃，计入对账报告；
 *   死事件 author 获小 ID 段墓碑（agents 表无行，UI 显示已删除 Agent）；
 *   死 credential 引用与 agentChanges 死条目按拍板剔除并报告；
 * - 附件以引用驱动：被 tasks.description / taskEvents.content 引用且文件存在的建行并拷贝，
 *   死引用与孤儿文件计入报告不中断；拷贝失败回滚 DB 并清理本次已拷贝文件。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import { parseAttachmentRef } from '../attachment-ref.js'
import { extractAttachmentRefs } from '../markdown-attachments.js'
import { buildV5IdMaps, type V5IdMaps } from './v5-import-ids.js'
import {
  buildAgentChanges,
  isDroppedEventType,
  isImportableEventType,
  mapEndedReason,
  mapRepoType,
  normalizeEventAuthor,
  resolveWorkflowStage,
} from './v5-import-mapping.js'
import { type NameRename, proposedAgentName, resolveUniqueNames } from './v5-import-names.js'
import { rewriteAgentChanges, rewriteIdArray, rewriteMentions } from './v5-import-text.js'

export interface V5ImportFs {
  copyAttachment(from: string, to: string): void
  /** 失败清理：删除本次导入已拷贝的附件文件 */
  removeAttachment(path: string): void
  listUploadFiles(): Array<{ relativePath: string; absolutePath: string; sizeBytes: number }>
}

export interface V5ImportOptions {
  /** v6 Server 库（已迁移，含目标 computer 行） */
  target: Database.Database
  /** v5 快照库（建议 readonly 打开） */
  source: Database.Database
  /** agents / sessions / local_path repos 挂载的目标 computer 数字 id */
  computerId: number
  /** uploads 根目录（按序查找，v5 优先、v4 兜底恢复 v4→v5 导入未跟随的文件） */
  uploadsDirs: string[]
  /** v6 附件根目录 */
  attachmentDir: string
  /** active session 终态化时间戳，默认当前时间 */
  now?: number
  /** 文件系统访问注入点（默认真实 fs） */
  fs?: V5ImportFs
}

interface TableCount {
  table: string
  source: number
  imported: number
  dropped: number
}

export interface DeadAuthorReport {
  slug: string
  tombstoneId: number
  events: number
}

export interface RenamedName {
  table: string
  key: string
  from: string
  to: string
}

export interface DroppedCredentialRef {
  task: string
  credential: string
}

/** 各实体新数字 ID 的区间摘要（导入后业务自增从 max 之上继续） */
export interface V5IdRanges {
  modelProviders: { min: number; max: number } | null
  credentials: { min: number; max: number } | null
  repos: { min: number; max: number } | null
  deadAuthors: { min: number; max: number } | null
  agents: { min: number; max: number } | null
  tasks: { min: number; max: number } | null
  sessions: { min: number; max: number } | null
}

export interface V5ImportReport {
  tables: TableCount[]
  taskEvents: { source: number; imported: number; dropped: number }
  agents: { source: number; imported: number; dropped: number }
  sessions: { source: number; imported: number; dropped: number }
  /** v5 已删除 repo 但任务仍在：补建的 git 桩 repo（占 repo ID 小段） */
  stubRepos: string[]
  /** 死事件 author → 墓碑 ID 与命中事件数 */
  deadAuthors: DeadAuthorReport[]
  /** NOCASE 撞名消歧明细（真实数据无冲突，规则兜底） */
  renamedNames: RenamedName[]
  /** 任务 credentialIds 中被剔除的死凭证引用 */
  droppedCredentialRefs: DroppedCredentialRef[]
  /** agentChanges 中被剔除的死 agent 条目数 */
  droppedAgentChanges: number
  /** mention 文本重写计数（keptUnmapped 为死引用/保留别名原样保留数） */
  mentions: { rewritten: number; keptUnmapped: number }
  /** 各实体新数字 ID 区间（空表为 null） */
  idRanges: V5IdRanges
  attachments: {
    filesFound: number
    imported: number
    orphans: number
    missing: number
    missingRefs: string[]
  }
}

const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  csv: 'text/csv',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  py: 'text/x-python',
  ts: 'text/x-typescript',
  json: 'application/json',
  pdf: 'application/pdf',
  xml: 'application/xml',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
}

function mediaTypeFor(extension: string): string {
  return MEDIA_TYPES[extension] ?? 'application/octet-stream'
}

function createdAtFromDir(dateDir: string): number {
  const year = Number(dateDir.slice(0, 4))
  const month = Number(dateDir.slice(4, 6))
  const day = Number(dateDir.slice(6, 8))
  const at = Date.UTC(year, month - 1, day)
  if (Number.isNaN(at)) throw new Error(`Invalid attachment date directory: ${dateDir}`)
  return at
}

function defaultFs(uploadsDirs: string[]): V5ImportFs {
  return {
    copyAttachment(from: string, to: string) {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
    },
    removeAttachment(path: string) {
      unlinkSync(path)
    },
    listUploadFiles() {
      const files: Array<{ relativePath: string; absolutePath: string; sizeBytes: number }> = []
      const seen = new Set<string>()
      for (const uploadsDir of uploadsDirs) {
        if (!existsSync(uploadsDir)) continue
        for (const date of readdirSync(uploadsDir)) {
          const dateDir = join(uploadsDir, date)
          for (const name of readdirSync(dateDir)) {
            const relativePath = `${date}/${name}`
            if (seen.has(relativePath)) continue
            seen.add(relativePath)
            const absolutePath = join(dateDir, name)
            files.push({ relativePath, absolutePath, sizeBytes: statSync(absolutePath).size })
          }
        }
      }
      return files
    },
  }
}

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function int(value: unknown): number {
  return Number(value)
}

function nullableInt(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

/** 映射表值域摘要；空表返回 null。 */
function rangeOf(map: Map<string, number>): { min: number; max: number } | null {
  let min = Number.POSITIVE_INFINITY
  let max = 0
  for (const id of map.values()) {
    if (id < min) min = id
    if (id > max) max = id
  }
  return Number.isFinite(min) ? { min, max } : null
}

/** 清空 v6 业务表（FK 约束下子表先删），保留 computers 与 __server_migrations。 */
function clearBusinessTables(db: Database.Database): void {
  const order = [
    'taskEvents',
    'sessions',
    'memoryReinforces',
    'memories',
    'tasks',
    'agents',
    'attachments',
    'repos',
    'credentialFiles',
    'credentials',
    'modelProviders',
    'collections',
    'pullRequests',
  ]
  for (const table of order) db.exec(`DELETE FROM ${table}`)
}

/** 附件引用收集：按任务、事件顺序，每个 ref 归属首个引用它的任务。 */
function collectAttachmentRefs(source: Database.Database): Map<string, string> {
  const refs = new Map<string, string>()
  for (const task of source
    .prepare('SELECT id,description FROM tasks ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    for (const ref of extractAttachmentRefs(str(task.description ?? '')))
      if (!refs.has(ref)) refs.set(ref, str(task.id))
  }
  for (const event of source
    .prepare('SELECT task_id,content FROM task_events WHERE content IS NOT NULL ORDER BY id')
    .iterate() as Iterable<Row>) {
    for (const ref of extractAttachmentRefs(str(event.content)))
      if (!refs.has(ref)) refs.set(ref, str(event.task_id))
  }
  return refs
}

interface ImportContext {
  target: Database.Database
  source: Database.Database
  computerId: number
  maps: V5IdMaps
  names: {
    providers: Map<string, string>
    credentials: Map<string, string>
    repos: Map<string, string>
    agents: Map<string, string>
  }
  now: number
  report: V5ImportReport
  fs: V5ImportFs
  uploadsDirs: string[]
  attachmentDir: string
  /** 本次导入已拷贝的附件目标路径（失败清理用） */
  copiedAttachments: string[]
}

function trackMentionRewrite(ctx: ImportContext, text: string | null): string | null {
  if (text === null) return null
  const result = rewriteMentions(text, {
    agents: ctx.maps.agents,
    tasks: ctx.maps.tasks,
    repos: ctx.maps.repos,
    credentials: ctx.maps.credentials,
  })
  ctx.report.mentions.rewritten += result.rewritten
  ctx.report.mentions.keptUnmapped += result.matched - result.rewritten
  return result.text
}

function importModelProviders(ctx: ImportContext): void {
  const { source, target, maps, names, report } = ctx
  const table = 'modelProviders'
  const sourceCount = (
    source.prepare(`SELECT COUNT(*) AS n FROM model_providers`).get() as { n: number }
  ).n
  const insert = target.prepare(
    'INSERT INTO modelProviders(id,name,env,"order",createdAt,updatedAt) VALUES(?,?,?,?,?,?)',
  )
  for (const row of source
    .prepare('SELECT * FROM model_providers ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    const id = str(row.id)
    insert.run(
      maps.providers.get(id),
      names.providers.get(id),
      str(row.env ?? '{}'),
      nullableInt(row.order),
      int(row.created_at),
      int(row.updated_at),
    )
  }
  report.tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
}

function importCredentials(ctx: ImportContext): void {
  const { source, target, maps, names, report } = ctx
  const sourceCount = (
    source.prepare(`SELECT COUNT(*) AS n FROM credentials`).get() as { n: number }
  ).n
  const insert = target.prepare(
    'INSERT INTO credentials(id,name,description,instructions,envText,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)',
  )
  for (const row of source
    .prepare('SELECT * FROM credentials ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    const id = str(row.id)
    insert.run(
      maps.credentials.get(id),
      names.credentials.get(id),
      str(row.description ?? ''),
      str(row.instructions ?? ''),
      str(row.env_text ?? ''),
      int(row.created_at),
      int(row.updated_at),
    )
  }
  report.tables.push({
    table: 'credentials',
    source: sourceCount,
    imported: sourceCount,
    dropped: 0,
  })

  const fileCount = (
    source.prepare(`SELECT COUNT(*) AS n FROM credential_files`).get() as { n: number }
  ).n
  const insertFile = target.prepare(
    'INSERT INTO credentialFiles(id,credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)',
  )
  for (const row of source
    .prepare('SELECT * FROM credential_files ORDER BY id')
    .iterate() as Iterable<Row>) {
    const credentialId = maps.credentials.get(str(row.credential_id))
    if (credentialId === undefined)
      throw new Error(
        `credential_files.${row.id} references unmapped credential ${row.credential_id}`,
      )
    insertFile.run(
      int(row.id),
      credentialId,
      str(row.name),
      str(row.content),
      str(row.content_encoding),
      int(row.size_bytes),
      int(row.created_at),
      int(row.updated_at),
    )
  }
  report.tables.push({
    table: 'credentialFiles',
    source: fileCount,
    imported: fileCount,
    dropped: 0,
  })
}

function importRepos(ctx: ImportContext, stubRepos: string[]): void {
  const { source, target, maps, names, computerId, report } = ctx
  const table = 'repos'
  const sourceCount = (source.prepare(`SELECT COUNT(*) AS n FROM repos`).get() as { n: number }).n
  const insert = target.prepare(
    'INSERT INTO repos(id,name,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  )
  let imported = 0
  for (const row of source
    .prepare('SELECT * FROM repos ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    const id = str(row.id)
    const repoType = mapRepoType(str(row.repo_type))
    const credentialIds = rewriteIdArray(str(row.credential_ids ?? '[]'), maps.credentials, {
      label: `repos.${id}.credentialIds`,
      onUnmapped: 'throw',
    })
    insert.run(
      maps.repos.get(id),
      names.repos.get(id),
      repoType,
      repoType === 'local_path' ? computerId : null,
      nullableStr(row.git_url),
      nullableStr(row.branch),
      nullableStr(row.local_path),
      nullableStr(row.description),
      nullableStr(row.subdirectory),
      int(row.allow_init_script ?? 0),
      nullableStr(row.init_sh),
      nullableStr(row.workdir_cache_json),
      credentialIds.json,
      int(row.created_at),
      int(row.updated_at),
    )
    imported += 1
  }
  // v5 历史上删除 repo 不清任务：为仍被任务引用的缺失 repo 补建 git 桩（无 remote，占小 ID 段）
  for (const repoId of stubRepos) {
    const earliest = (
      source.prepare('SELECT MIN(created_at) AS at FROM tasks WHERE repo_id=?').get(repoId) as {
        at: number
      }
    ).at
    insert.run(
      maps.repos.get(repoId),
      names.repos.get(repoId),
      'git',
      null,
      null,
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      '[]',
      earliest,
      earliest,
    )
    report.stubRepos.push(repoId)
  }
  report.tables.push({ table, source: sourceCount, imported, dropped: sourceCount - imported })
}

function importAgents(ctx: ImportContext): void {
  const { source, target, maps, names, computerId, report } = ctx
  const sourceCount = (source.prepare(`SELECT COUNT(*) AS n FROM agents`).get() as { n: number }).n
  const insert = target.prepare(
    'INSERT INTO agents(id,computerId,name,description,providerId,runtimeType,builtinModel,"order",createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)',
  )
  let imported = 0
  for (const row of source
    .prepare('SELECT * FROM agents ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    if (str(row.runtime_type) === 'external') continue
    const id = str(row.id)
    let providerId: number | null = null
    const rawProvider = nullableStr(row.provider_id)
    if (rawProvider !== null && rawProvider !== '') {
      providerId = maps.providers.get(rawProvider) ?? null
      if (providerId === null)
        throw new Error(`agents.${id} references unmapped provider ${rawProvider}`)
    }
    insert.run(
      maps.agents.get(id),
      computerId,
      names.agents.get(id),
      str(row.description ?? ''),
      providerId,
      str(row.runtime_type),
      str(row.builtin_model ?? ''),
      nullableInt(row.order),
      int(row.created_at),
      int(row.updated_at),
    )
    imported += 1
  }
  report.agents = { source: sourceCount, imported, dropped: sourceCount - imported }
}

function importAgentMemories(ctx: ImportContext): void {
  const { source, target, maps, report } = ctx
  const table = 'memories'
  const sourceCount = (
    source.prepare(`SELECT COUNT(*) AS n FROM agent_memories`).get() as { n: number }
  ).n
  const insert = target.prepare(
    "INSERT INTO memories(id,scope,agentId,repoId,content,maintainedBy,createdTaskId,createdAgentId,lastUsedTaskId,usedTaskCount,lastActivatedAt,createdAt,updatedAt,deletedAt) VALUES(?,'agent',?,NULL,?,?,?,NULL,?,0,?,?,?,?)",
  )
  const mapTask = (value: string | null, label: string): number | null => {
    if (value === null) return null
    const mapped = maps.tasks.get(value)
    if (mapped === undefined) throw new Error(`${label} references unmapped task ${value}`)
    return mapped
  }
  for (const row of source
    .prepare('SELECT * FROM agent_memories ORDER BY id')
    .iterate() as Iterable<Row>) {
    const agentId = maps.agents.get(str(row.agent_id))
    if (agentId === undefined)
      throw new Error(`agent_memories.${row.id} references unmapped agent ${row.agent_id}`)
    insert.run(
      int(row.id),
      agentId,
      str(row.content),
      str(row.maintained_by),
      mapTask(nullableStr(row.created_task_id), `agent_memories.${row.id}.createdTaskId`),
      mapTask(nullableStr(row.last_used_task_id), `agent_memories.${row.id}.lastUsedTaskId`),
      int(row.last_activated_at),
      int(row.created_at),
      int(row.updated_at),
      nullableInt(row.deleted_at),
    )
  }
  report.tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
}

function importTasks(ctx: ImportContext): void {
  const { source, target, maps, report } = ctx
  const table = 'tasks'
  const sourceCount = (source.prepare(`SELECT COUNT(*) AS n FROM tasks`).get() as { n: number }).n
  const insert = target.prepare(
    'INSERT INTO tasks(id,repoId,title,description,status,agentIds,pausedAgentIds,executorAgentId,reviewerAgentId,lastEventId,relatedIds,createdAt,updatedAt,closedAt,isRecurring,recurrenceRule,dtstart,lastTriggeredAt,recurringAgentIds,nextRunAt,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled,autoFollowUpLastActivityAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  )
  const mapAgentRef = (value: string | null, label: string): number | null => {
    if (value === null) return null
    const mapped = maps.agents.get(value)
    if (mapped === undefined) throw new Error(`${label} references unmapped agent ${value}`)
    return mapped
  }
  for (const row of source
    .prepare('SELECT * FROM tasks ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    const id = str(row.id)
    const newId = maps.tasks.get(id)
    if (newId === undefined) throw new Error(`Unmapped task ${id}`)
    const agentIds = rewriteIdArray(str(row.agent_ids ?? '[]'), maps.agents, {
      label: `tasks.${id}.agentIds`,
      onUnmapped: 'throw',
    })
    const pausedAgentIds = rewriteIdArray(str(row.paused_agent_ids ?? '[]'), maps.agents, {
      label: `tasks.${id}.pausedAgentIds`,
      onUnmapped: 'throw',
    })
    const recurringAgentIds = rewriteIdArray(str(row.recurring_agent_ids ?? '[]'), maps.agents, {
      label: `tasks.${id}.recurringAgentIds`,
      onUnmapped: 'throw',
    })
    const relatedIds = rewriteIdArray(str(row.related_ids ?? '[]'), maps.tasks, {
      label: `tasks.${id}.relatedIds`,
      onUnmapped: 'throw',
    })
    const referencedRepoIds = rewriteIdArray(str(row.referenced_repo_ids ?? '[]'), maps.repos, {
      label: `tasks.${id}.referencedRepoIds`,
      onUnmapped: 'throw',
    })
    // 死凭证引用已拍板剔除（不补假凭证），明细进报告
    const credentialIds = rewriteIdArray(str(row.credential_ids ?? '[]'), maps.credentials, {
      label: `tasks.${id}.credentialIds`,
      onUnmapped: 'drop',
    })
    for (const dropped of credentialIds.dropped)
      report.droppedCredentialRefs.push({ task: id, credential: dropped })
    const workflowStage = resolveWorkflowStage(
      nullableStr(row.workflow_stage),
      nullableStr(row.stage),
      str(row.status),
    )
    insert.run(
      newId,
      maps.repos.get(str(row.repo_id)),
      str(row.title),
      trackMentionRewrite(ctx, str(row.description ?? '')) ?? '',
      str(row.status),
      agentIds.json,
      pausedAgentIds.json,
      mapAgentRef(nullableStr(row.executor_agent_id), `tasks.${id}.executorAgentId`),
      mapAgentRef(nullableStr(row.reviewer_agent_id), `tasks.${id}.reviewerAgentId`),
      nullableInt(row.last_event_id),
      relatedIds.json,
      int(row.created_at),
      int(row.updated_at),
      nullableInt(row.closed_at),
      int(row.is_recurring ?? 0),
      nullableStr(row.recurrence_rule),
      nullableInt(row.dtstart),
      nullableInt(row.last_triggered_at),
      recurringAgentIds.json,
      nullableInt(row.next_run_at),
      workflowStage,
      int(row.privileged_mode ?? 0),
      credentialIds.json,
      referencedRepoIds.json,
      int(row.auto_follow_up_enabled ?? 0),
      nullableInt(row.auto_follow_up_last_activity_at),
    )
  }
  report.tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
}

function importTaskEvents(ctx: ImportContext): void {
  const { source, target, maps, report } = ctx
  const sourceCount = (
    source.prepare(`SELECT COUNT(*) AS n FROM task_events`).get() as { n: number }
  ).n
  const insert = target.prepare(
    'INSERT INTO taskEvents(id,taskId,type,authorId,authorType,authorTaskId,createdAt,content,agentChanges,relatedTaskId,workflowAction,oldStage,newStage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
  )
  const deadAuthorEvents = new Map<string, number>()
  let imported = 0
  for (const row of source
    .prepare('SELECT * FROM task_events ORDER BY id')
    .iterate() as Iterable<Row>) {
    const type = str(row.type)
    if (isDroppedEventType(type)) continue
    if (!isImportableEventType(type))
      throw new Error(`Unknown v5 event type '${type}' at task_events.${row.id}`)
    const v5TaskId = str(row.task_id)
    const newTaskId = maps.tasks.get(v5TaskId)
    if (newTaskId === undefined)
      throw new Error(`task_events.${row.id} references unmapped task ${v5TaskId}`)
    const author = normalizeEventAuthor(
      str(row.author_type),
      nullableStr(row.author_id),
      nullableStr(row.author_task_id),
      v5TaskId,
    )
    let authorId: number | null = null
    let authorTaskId: number | null = null
    if (author.authorId !== null) {
      const slug = author.authorId
      authorId = maps.agents.get(slug) ?? maps.deadAuthors.get(slug) ?? null
      if (authorId === null)
        throw new Error(`task_events.${row.id} references unmapped author ${slug}`)
      if (!maps.agents.has(slug)) deadAuthorEvents.set(slug, (deadAuthorEvents.get(slug) ?? 0) + 1)
      const rawTask = author.authorTaskId
      authorTaskId = (rawTask !== null ? maps.tasks.get(rawTask) : undefined) ?? newTaskId
    }
    let agentChanges: string | null = null
    if (type === 'agents_updated') {
      const changes = JSON.parse(
        buildAgentChanges(
          nullableStr(row.changes_json),
          nullableStr(row.agents_added),
          nullableStr(row.agents_removed),
          nullableStr(row.agents_paused),
        ),
      ) as Array<Record<string, unknown>>
      const rewritten = rewriteAgentChanges(changes, maps.agents)
      report.droppedAgentChanges += rewritten.dropped
      agentChanges = JSON.stringify(rewritten.changes)
    }
    const relatedTaskId =
      type === 'tasks_linked' && row.related_task_id !== null && row.related_task_id !== undefined
        ? (() => {
            const mapped = maps.tasks.get(str(row.related_task_id))
            if (mapped === undefined)
              throw new Error(
                `task_events.${row.id} references unmapped related task ${row.related_task_id}`,
              )
            return mapped
          })()
        : null
    insert.run(
      int(row.id),
      newTaskId,
      type,
      authorId,
      str(row.author_type),
      authorTaskId,
      int(row.created_at),
      trackMentionRewrite(ctx, nullableStr(row.content)),
      agentChanges,
      relatedTaskId,
      type === 'workflow_action' ? nullableStr(row.workflow_action) : null,
      type === 'workflow_action' ? nullableStr(row.old_stage) : null,
      type === 'workflow_action' ? nullableStr(row.new_stage) : null,
    )
    imported += 1
  }
  for (const [slug, events] of deadAuthorEvents)
    report.deadAuthors.push({ slug, tombstoneId: maps.deadAuthors.get(slug) as number, events })
  report.taskEvents = { source: sourceCount, imported, dropped: sourceCount - imported }
}

function importSessions(ctx: ImportContext): void {
  const { source, target, maps, computerId, now, report } = ctx
  const sourceCount = (source.prepare(`SELECT COUNT(*) AS n FROM sessions`).get() as { n: number })
    .n
  const insert = target.prepare(
    "INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,desiredReason,lastStatus,lastStatusAt,createdAt,updatedAt,desiredEndedAt) VALUES(?,?,?,?,'ended',?,?,?,?,?,?)",
  )
  let imported = 0
  for (const row of source
    .prepare('SELECT * FROM sessions ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    const sid = str(row.id)
    const newId = maps.sessions.get(sid)
    if (newId === undefined) continue // 引用不存在 agent/task 的孤儿投影（#509 拍板跳过）
    const endedAt = nullableInt(row.ended_at) ?? now
    const rawReason = nullableStr(row.ended_reason)
    const reason = mapEndedReason(rawReason) ?? 'abandon'
    const lastStatus = rawReason === 'failed' ? 'failed' : 'ended'
    insert.run(
      newId,
      maps.tasks.get(str(row.task_id)),
      maps.agents.get(str(row.agent_id)),
      computerId,
      reason,
      lastStatus,
      endedAt,
      int(row.created_at),
      endedAt,
      endedAt,
    )
    imported += 1
  }
  report.sessions = { source: sourceCount, imported, dropped: sourceCount - imported }
}

function importCollectionsAndPullRequests(ctx: ImportContext): void {
  const { source, target, maps, report } = ctx
  const collectionCount = (
    source.prepare(`SELECT COUNT(*) AS n FROM collections`).get() as { n: number }
  ).n
  const insertCollection = target.prepare(
    'INSERT INTO collections(id,name,repoIds,"order",createdAt,updatedAt) VALUES(?,?,?,?,?,?)',
  )
  for (const row of source
    .prepare('SELECT * FROM collections ORDER BY id')
    .iterate() as Iterable<Row>) {
    const repoIds = rewriteIdArray(str(row.repo_ids ?? '[]'), maps.repos, {
      label: `collections.${row.id}.repoIds`,
      onUnmapped: 'throw',
    })
    insertCollection.run(
      int(row.id),
      str(row.name),
      repoIds.json,
      int(row.order ?? 0),
      int(row.created_at),
      int(row.updated_at),
    )
  }
  report.tables.push({
    table: 'collections',
    source: collectionCount,
    imported: collectionCount,
    dropped: 0,
  })

  const prCount = (source.prepare(`SELECT COUNT(*) AS n FROM pull_requests`).get() as { n: number })
    .n
  const insertPr = target.prepare(
    'INSERT INTO pullRequests(id,canonicalUrl,platform,host,repositoryPath,number,title,state,author,isDraft,headLabel,baseLabel,mergeState,platformUpdatedAt,createdAt,lastRefreshedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  )
  for (const row of source
    .prepare('SELECT * FROM pull_requests ORDER BY id')
    .iterate() as Iterable<Row>)
    insertPr.run(
      int(row.id),
      str(row.canonical_url),
      str(row.platform),
      str(row.host),
      str(row.repository_path),
      int(row.number),
      str(row.title),
      str(row.state),
      nullableStr(row.author),
      int(row.is_draft ?? 0),
      str(row.head_label),
      str(row.base_label),
      str(row.merge_state),
      int(row.platform_updated_at),
      int(row.created_at),
      int(row.last_refreshed_at),
    )
  report.tables.push({ table: 'pullRequests', source: prCount, imported: prCount, dropped: 0 })
}

function importAttachments(ctx: ImportContext): void {
  const { target, source, maps, report, fs, attachmentDir } = ctx
  const refs = collectAttachmentRefs(source)
  const files = fs.listUploadFiles()
  const filesByRef = new Map(files.map((file) => [file.relativePath, file]))
  const copy = fs.copyAttachment.bind(fs)
  report.attachments.filesFound = files.length
  const insert = target.prepare(
    'INSERT INTO attachments(id,taskId,filename,extension,mediaType,sizeBytes,createdAt) VALUES(?,?,?,?,?,?,?)',
  )
  for (const [ref, v5TaskId] of refs) {
    const file = filesByRef.get(ref)
    if (!file) {
      report.attachments.missing += 1
      report.attachments.missingRefs.push(ref)
      continue
    }
    let location: { date: string; id: string; extension: string }
    try {
      location = parseAttachmentRef(ref)
    } catch {
      report.attachments.missing += 1
      report.attachments.missingRefs.push(ref)
      continue
    }
    const taskId = maps.tasks.get(v5TaskId)
    if (taskId === undefined)
      throw new Error(`Attachment ${ref} references unmapped task ${v5TaskId}`)
    const filename = `${location.id}.${location.extension}`
    insert.run(
      location.id,
      taskId,
      filename,
      location.extension,
      mediaTypeFor(location.extension),
      file.sizeBytes,
      createdAtFromDir(location.date),
    )
    const destination = join(attachmentDir, ref)
    copy(file.absolutePath, destination)
    ctx.copiedAttachments.push(destination)
    report.attachments.imported += 1
  }
  for (const file of files) if (!refs.has(file.relativePath)) report.attachments.orphans += 1
}

export function runV5Import(options: V5ImportOptions): V5ImportReport {
  const { target, source, computerId } = options
  const now = options.now ?? Date.now()

  // 数字 ID 映射与名称在事务前构建：源数据越界/异常此时抛错，目标库完全未动
  const assignment = buildV5IdMaps(source)
  const maps = assignment.maps
  const providerRows = source
    .prepare('SELECT id FROM model_providers ORDER BY created_at,id')
    .all() as Array<{ id: string }>
  const providerNames = resolveUniqueNames(
    providerRows.map((row) => ({ key: row.id, proposed: row.id })),
  )
  const credentialRows = source
    .prepare('SELECT id,name FROM credentials ORDER BY created_at,id')
    .all() as Array<{ id: string; name: string }>
  const credentialNames = resolveUniqueNames(
    credentialRows.map((row) => ({ key: row.id, proposed: row.name })),
  )
  const repoRows = source.prepare('SELECT id FROM repos ORDER BY created_at,id').all() as Array<{
    id: string
  }>
  const repoNames = resolveUniqueNames(
    [...assignment.stubRepos, ...repoRows.map((row) => row.id)].map((id) => ({
      key: id,
      proposed: id,
    })),
  )
  const agentRows = source
    .prepare(
      "SELECT id,display_name FROM agents WHERE runtime_type != 'external' ORDER BY created_at,id",
    )
    .all() as Array<{ id: string; display_name: string }>
  const agentNames = resolveUniqueNames(
    agentRows.map((row) => ({
      key: row.id,
      proposed: proposedAgentName(row.display_name, row.id),
    })),
  )
  const renamedNames: RenamedName[] = []
  const collectRenames = (table: string, renames: NameRename[]) => {
    for (const item of renames) renamedNames.push({ table, ...item })
  }
  collectRenames('modelProviders', providerNames.renames)
  collectRenames('credentials', credentialNames.renames)
  collectRenames('repos', repoNames.renames)
  collectRenames('agents', agentNames.renames)

  const computer = target.prepare('SELECT id FROM computers WHERE id=?').get(computerId)
  if (!computer) throw new Error(`Target computer not found: ${computerId}`)

  const report: V5ImportReport = {
    tables: [],
    taskEvents: { source: 0, imported: 0, dropped: 0 },
    agents: { source: 0, imported: 0, dropped: 0 },
    sessions: { source: 0, imported: 0, dropped: 0 },
    stubRepos: [],
    deadAuthors: [],
    renamedNames,
    droppedCredentialRefs: [],
    droppedAgentChanges: 0,
    mentions: { rewritten: 0, keptUnmapped: 0 },
    idRanges: {
      modelProviders: rangeOf(maps.providers),
      credentials: rangeOf(maps.credentials),
      repos: rangeOf(maps.repos),
      deadAuthors: rangeOf(maps.deadAuthors),
      agents: rangeOf(maps.agents),
      tasks: rangeOf(maps.tasks),
      sessions: rangeOf(maps.sessions),
    },
    attachments: { filesFound: 0, imported: 0, orphans: 0, missing: 0, missingRefs: [] },
  }

  const fs = options.fs ?? defaultFs(options.uploadsDirs)
  const ctx: ImportContext = {
    target,
    source,
    computerId,
    maps,
    names: {
      providers: providerNames.names,
      credentials: credentialNames.names,
      repos: repoNames.names,
      agents: agentNames.names,
    },
    now,
    report,
    fs,
    uploadsDirs: options.uploadsDirs,
    attachmentDir: options.attachmentDir,
    copiedAttachments: [],
  }

  target.pragma('foreign_keys = ON')
  try {
    target.transaction(() => {
      clearBusinessTables(target)
      importModelProviders(ctx)
      importCredentials(ctx)
      importRepos(ctx, assignment.stubRepos)
      importAgents(ctx)
      importAgentMemories(ctx)
      importTasks(ctx)
      importTaskEvents(ctx)
      importSessions(ctx)
      importCollectionsAndPullRequests(ctx)
      importAttachments(ctx)
    })()
  } catch (error) {
    // DB 已由事务回滚；文件系统非事务，逐个清理本次已拷贝的附件
    for (const path of ctx.copiedAttachments) {
      try {
        fs.removeAttachment(path)
      } catch {
        // 清理失败不掩盖原始导入错误
      }
    }
    throw error
  }

  const violations = target.pragma('foreign_key_check') as unknown[]
  if (violations.length > 0)
    throw new Error(`Foreign key violations after import: ${JSON.stringify(violations)}`)
  return report
}
